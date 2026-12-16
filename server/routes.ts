import type { Express, Request, Response } from "express";
import { Modality } from "@google/genai";
import { createGeminiClient, GEMINI_TEXT_MODEL } from "./geminiClient";
import { storage } from "./storage";
import { insertChapterSchema, insertProblemSchema, insertBlockSchema, insertPromptSchema, submitSelfReviewSchema, type QuizBlockContent } from "@shared/schema";
import { stripQuizAnswers } from "@shared/quiz";
import { registerObjectStorageRoutes, ObjectStorageService } from "./replit_integrations/object_storage";
import { registerLmsRoutes } from "./lms/routes";
import { registerArticleRoutes } from "./lms/articles";
import { lmsStorage } from "./lms/storage";
import { runSelfReviewCheck, AiUnavailableError, processTemplate } from "./lms/aiCheck";
import { checkAndIssueCertificatesForProblem } from "./lms/roadmap";
import { requireAuth, requireRole, type AuthedRequest } from "./lms/auth";
import { z } from "zod";
import { randomUUID } from "crypto";

const ai = createGeminiClient();

const imageAi = ai;

const objectStorageService = new ObjectStorageService();

// Default prompts
const DEFAULT_EXPLANATION_TEMPLATE = `#命令書:   
あなたは教育のスペシャリストであり、プロのwebエンジニアです。
コードが存在している場合、コードは問題に対する模範解答です。この問題、およびコードに対する解説を作成してください。

#制約条件
- 解答者、担当メンターも初学者と想定して、優しい解説を作成する

#入力文
- 問題
{{problem}}
{{#if imageUrl}}- 問題の画像: {{imageUrl}}{{/if}}
{{#if code}}- コード全部
\`\`\`
{{code}}
\`\`\`
{{/if}}

#出力文  
以下の内容で、md形式で出力してください。
## コードの解説
このプロパティは○○のために必要です、使われています、など
## この課題のポイント
何回も書くのは冗長なのでまとめられていますね。など工夫点
## 初心者のよくある間違い
2重で中央寄せしてしまう、中央寄せを親のpaddingでしてしまうなど、無駄な記述や、ただし使い方ではないパターンなど用意したい
## この課題の採点基準
この課題を達成するうえで必達の項目を考えて洗い出してください。模範解答と違くてもOKの判断を出すための項目です。
凡ミスなどは注意くらいにとどめます。
## 理解度を図る質問例`;

const DEFAULT_REVIEW_TEMPLATE = `#命令書:   
あなたは教育のスペシャリストであり、プロのwebエンジニアです。
問題や解説をもとにコードレビューを行ってください。

#制約条件
対象は基本的に初学者なので、丁寧な言い回しでフィードバックすること。

#入力文
・問題データ
{{problem}}
{{#if modelCode}}
・模範解答コード
\`\`\`
{{modelCode}}
\`\`\`
{{/if}}
{{#if explanation}}
・解説文
{{explanation}}
{{/if}}

・レビュー対象のコード
\`\`\`
{{reviewCode}}
\`\`\`

#出力文  
以下の内容で、md形式で出力してください。
## 総評
ぱっと見の総評、全体像
## よくできているところ
ここまでできてて素晴らしいです、など前向きなフィードバック
## こうするともっといいところ（あれば）
リファクタリング的な目線だったり、違う方法の提示だったり、「ここが違う！」というよりもより良いやり方の提示
## 修正が必要なところ（あれば）
絶対に直さなければいけないところを列挙。指摘だけで済む場合など、修正点がない場合は無しでOK。`;

export async function registerRoutes(app: Express): Promise<void> {
  // The curriculum editor (chapters/problems/blocks/prompts/AI tools) is admin-only.
  // Learners get read access only to what client/src/pages/learn/* fetches, and
  // the token-based self-review endpoints stay public (used without login).
  const requireAdmin = [requireAuth, requireRole("admin")] as const;
  const requireLearner = [requireAuth, requireRole(["learner", "admin"])] as const;

  // Only the admin editors upload files; serving them (/objects/*) is unchanged.
  app.use("/api/uploads", ...requireAdmin);

  // Register object storage routes for file uploads
  registerObjectStorageRoutes(app);

  // Register LMS routes (auth, admin, learner)
  registerLmsRoutes(app);

  // Register article routes (読み物の記事: admin management + signed-in reading)
  registerArticleRoutes(app);

  // ============================================
  // Chapter Routes
  // ============================================

  // Get all chapters with problem counts
  app.get("/api/chapters", ...requireAdmin, async (req, res) => {
    try {
      const chapters = await storage.getChapters();
      res.json(chapters);
    } catch (error) {
      console.error("Error fetching chapters:", error);
      res.status(500).json({ error: "チャプターの取得に失敗しました" });
    }
  });

  // Get all genres
  app.get("/api/genres", ...requireAdmin, async (req, res) => {
    try {
      const genres = await storage.getGenres();
      res.json(genres);
    } catch (error) {
      console.error("Error fetching genres:", error);
      res.status(500).json({ error: "ジャンルの取得に失敗しました" });
    }
  });

  // Get a single chapter
  app.get("/api/chapters/:id", ...requireAdmin, async (req, res) => {
    try {
      const chapter = await storage.getChapter((req.params.id as string));
      if (!chapter) {
        return res.status(404).json({ error: "チャプターが見つかりません" });
      }
      res.json(chapter);
    } catch (error) {
      console.error("Error fetching chapter:", error);
      res.status(500).json({ error: "チャプターの取得に失敗しました" });
    }
  });

  // Create a new chapter
  app.post("/api/chapters", ...requireAdmin, async (req, res) => {
    try {
      const parsed = insertChapterSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "無効なデータです", details: parsed.error });
      }
      const chapter = await storage.createChapter(parsed.data);
      res.status(201).json(chapter);
    } catch (error) {
      console.error("Error creating chapter:", error);
      res.status(500).json({ error: "チャプターの作成に失敗しました" });
    }
  });

  // Update a chapter
  app.patch("/api/chapters/:id", ...requireAdmin, async (req, res) => {
    try {
      const chapter = await storage.updateChapter((req.params.id as string), req.body);
      if (!chapter) {
        return res.status(404).json({ error: "チャプターが見つかりません" });
      }
      res.json(chapter);
    } catch (error) {
      console.error("Error updating chapter:", error);
      res.status(500).json({ error: "チャプターの更新に失敗しました" });
    }
  });

  // Delete a chapter
  app.delete("/api/chapters/:id", ...requireAdmin, async (req, res) => {
    try {
      await storage.deleteChapter((req.params.id as string));
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting chapter:", error);
      res.status(500).json({ error: "チャプターの削除に失敗しました" });
    }
  });

  // Reorder chapters
  app.post("/api/chapters/reorder", ...requireAdmin, async (req, res) => {
    try {
      const { orderedIds } = req.body;
      if (!Array.isArray(orderedIds)) {
        return res.status(400).json({ error: "orderedIds must be an array" });
      }
      await storage.reorderChapters(orderedIds);
      res.json({ success: true });
    } catch (error) {
      console.error("Error reordering chapters:", error);
      res.status(500).json({ error: "チャプターの並び替えに失敗しました" });
    }
  });

  // ============================================
  // Problem Routes
  // ============================================

  // Get problems for a chapter
  app.get("/api/chapters/:chapterId/problems", ...requireAdmin, async (req, res) => {
    try {
      const problems = await storage.getProblems((req.params.chapterId as string));
      res.json(problems);
    } catch (error) {
      console.error("Error fetching problems:", error);
      res.status(500).json({ error: "問題の取得に失敗しました" });
    }
  });

  // Get a single problem with blocks
  app.get("/api/problems/:id", ...requireLearner, async (req: AuthedRequest, res) => {
    try {
      const problem = await storage.getProblemWithBlocks((req.params.id as string));
      if (!problem) {
        return res.status(404).json({ error: "問題が見つかりません" });
      }
      // Learners only need the blocks their page renders; "code" (模範解答) and
      // "text" (解説) stay admin-only so they can't be read via the API.
      if (req.user?.role !== "admin") {
        // Quiz blocks are needed to render the questions, but their answers and
        // explanations are graded/shown by the server only after a full pass.
        const blocks = problem.blocks
          .filter((b) => b.type !== "code" && b.type !== "text")
          .map((b) => (b.type === "quiz" ? { ...b, content: stripQuizAnswers(b.content as QuizBlockContent) } : b));
        return res.json({ ...problem, blocks });
      }
      res.json(problem);
    } catch (error) {
      console.error("Error fetching problem:", error);
      res.status(500).json({ error: "問題の取得に失敗しました" });
    }
  });

  // Create a new problem
  app.post("/api/problems", ...requireAdmin, async (req, res) => {
    try {
      const parsed = insertProblemSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "無効なデータです", details: parsed.error });
      }
      const problem = await storage.createProblem(parsed.data);
      res.status(201).json(problem);
    } catch (error) {
      console.error("Error creating problem:", error);
      res.status(500).json({ error: "問題の作成に失敗しました" });
    }
  });

  // Update a problem
  app.patch("/api/problems/:id", ...requireAdmin, async (req, res) => {
    try {
      const problem = await storage.updateProblem((req.params.id as string), req.body);
      if (!problem) {
        return res.status(404).json({ error: "問題が見つかりません" });
      }
      res.json(problem);
    } catch (error) {
      console.error("Error updating problem:", error);
      res.status(500).json({ error: "問題の更新に失敗しました" });
    }
  });

  // Delete a problem
  app.delete("/api/problems/:id", ...requireAdmin, async (req, res) => {
    try {
      await storage.deleteProblem((req.params.id as string));
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting problem:", error);
      res.status(500).json({ error: "問題の削除に失敗しました" });
    }
  });

  // Reorder problems
  app.post("/api/problems/reorder", ...requireAdmin, async (req, res) => {
    try {
      const { orderedIds } = req.body;
      if (!Array.isArray(orderedIds)) {
        return res.status(400).json({ error: "orderedIds must be an array" });
      }
      await storage.reorderProblems(orderedIds);
      res.json({ success: true });
    } catch (error) {
      console.error("Error reordering problems:", error);
      res.status(500).json({ error: "問題の並び替えに失敗しました" });
    }
  });

  // ============================================
  // Block Routes
  // ============================================

  // Get blocks for a problem
  app.get("/api/problems/:problemId/blocks", ...requireAdmin, async (req, res) => {
    try {
      const blocks = await storage.getBlocks((req.params.problemId as string));
      res.json(blocks);
    } catch (error) {
      console.error("Error fetching blocks:", error);
      res.status(500).json({ error: "ブロックの取得に失敗しました" });
    }
  });

  // Create a new block
  app.post("/api/blocks", ...requireAdmin, async (req, res) => {
    try {
      const parsed = insertBlockSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "無効なデータです", details: parsed.error });
      }
      const block = await storage.createBlock(parsed.data);
      res.status(201).json(block);
    } catch (error) {
      console.error("Error creating block:", error);
      res.status(500).json({ error: "ブロックの作成に失敗しました" });
    }
  });

  // Update a block
  app.patch("/api/blocks/:id", ...requireAdmin, async (req, res) => {
    try {
      const block = await storage.updateBlock((req.params.id as string), req.body);
      if (!block) {
        return res.status(404).json({ error: "ブロックが見つかりません" });
      }
      res.json(block);
    } catch (error) {
      console.error("Error updating block:", error);
      res.status(500).json({ error: "ブロックの更新に失敗しました" });
    }
  });

  // Delete a block
  app.delete("/api/blocks/:id", ...requireAdmin, async (req, res) => {
    try {
      await storage.deleteBlock((req.params.id as string));
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting block:", error);
      res.status(500).json({ error: "ブロックの削除に失敗しました" });
    }
  });

  // Reorder blocks
  app.post("/api/blocks/reorder", ...requireAdmin, async (req, res) => {
    try {
      const { orderedIds } = req.body;
      if (!Array.isArray(orderedIds)) {
        return res.status(400).json({ error: "orderedIds must be an array" });
      }
      await storage.reorderBlocks(orderedIds);
      res.json({ success: true });
    } catch (error) {
      console.error("Error reordering blocks:", error);
      res.status(500).json({ error: "ブロックの並び替えに失敗しました" });
    }
  });

  // ============================================
  // AI Routes
  // ============================================

  app.post("/api/ai/explain", ...requireAdmin, async (req, res) => {
    try {
      const { problem, code, imageUrl } = req.body;

      if (!problem) {
        return res.status(400).json({ error: "問題文が必要です" });
      }

      // Get custom prompt from database or use default
      const savedPrompt = await storage.getPrompt("explanation");
      const template = savedPrompt?.template || DEFAULT_EXPLANATION_TEMPLATE;

      const prompt = processTemplate(template, {
        problem,
        code,
        imageUrl,
      });

      const response = await ai.models.generateContent({
        model: GEMINI_TEXT_MODEL,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });

      const explanation = response.text || "解説を生成できませんでした。";

      res.json({ explanation });
    } catch (error) {
      console.error("AI説明生成エラー:", error);
      res.status(500).json({ error: "AI解説の生成に失敗しました" });
    }
  });

  // AI Code Review
  const reviewSchema = z.object({
    problem: z.string().min(1, "問題文が必要です").max(50000, "問題文が長すぎます"),
    modelCode: z.string().max(100000, "模範解答コードが長すぎます").optional(),
    explanation: z.string().max(50000, "解説文が長すぎます").optional(),
    reviewCode: z.string().min(1, "レビュー対象のコードが必要です").max(200000, "レビュー対象のコードが長すぎます"),
  });

  app.post("/api/ai/review", ...requireAdmin, async (req, res) => {
    try {
      const parseResult = reviewSchema.safeParse(req.body);
      if (!parseResult.success) {
        const errorMessage = parseResult.error.errors[0]?.message || "入力が無効です";
        return res.status(400).json({ error: errorMessage });
      }
      const { problem, modelCode, explanation, reviewCode } = parseResult.data;

      // Get custom prompt from database or use default
      const savedPrompt = await storage.getPrompt("review");
      const template = savedPrompt?.template || DEFAULT_REVIEW_TEMPLATE;

      const prompt = processTemplate(template, {
        problem,
        modelCode,
        explanation,
        reviewCode,
      });

      const response = await ai.models.generateContent({
        model: GEMINI_TEXT_MODEL,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });

      const review = response.text || "レビューを生成できませんでした。";

      res.json({ review });
    } catch (error) {
      console.error("AIレビュー生成エラー:", error);
      res.status(500).json({ error: "AIレビューの生成に失敗しました" });
    }
  });

  // ============================================
  // Prompt Routes
  // ============================================

  // Get all prompts
  app.get("/api/prompts", ...requireAdmin, async (req, res) => {
    try {
      const promptList = await storage.getPrompts();
      res.json(promptList);
    } catch (error) {
      console.error("Error fetching prompts:", error);
      res.status(500).json({ error: "プロンプトの取得に失敗しました" });
    }
  });

  // Get a single prompt
  app.get("/api/prompts/:id", ...requireAdmin, async (req, res) => {
    try {
      const prompt = await storage.getPrompt((req.params.id as string));
      if (!prompt) {
        return res.status(404).json({ error: "プロンプトが見つかりません" });
      }
      res.json(prompt);
    } catch (error) {
      console.error("Error fetching prompt:", error);
      res.status(500).json({ error: "プロンプトの取得に失敗しました" });
    }
  });

  // Create or update a prompt
  app.put("/api/prompts/:id", ...requireAdmin, async (req, res) => {
    try {
      const parseResult = insertPromptSchema.safeParse({
        ...req.body,
        id: req.params.id,
      });
      if (!parseResult.success) {
        return res.status(400).json({ error: "入力が無効です" });
      }
      const prompt = await storage.upsertPrompt(parseResult.data);
      res.json(prompt);
    } catch (error) {
      console.error("Error saving prompt:", error);
      res.status(500).json({ error: "プロンプトの保存に失敗しました" });
    }
  });

  // ============================================
  // Self Review Links Routes
  // ============================================

  app.post("/api/self-review-links", ...requireAdmin, async (req, res) => {
    try {
      const { problemId } = req.body;
      if (!problemId) {
        return res.status(400).json({ error: "problemIdが必要です" });
      }

      const existing = await storage.getSelfReviewLinkByProblemId(problemId);
      if (existing) {
        return res.json(existing);
      }

      const token = randomUUID().replace(/-/g, "").slice(0, 16);
      const link = await storage.createSelfReviewLink({ problemId, token });
      res.json(link);
    } catch (error) {
      console.error("Error creating self-review link:", error);
      res.status(500).json({ error: "リンクの作成に失敗しました" });
    }
  });

  app.get("/api/self-review-links/problem/:problemId", ...requireLearner, async (req, res) => {
    try {
      const link = await storage.getSelfReviewLinkByProblemId((req.params.problemId as string));
      if (!link) {
        return res.status(404).json({ error: "リンクが見つかりません" });
      }
      res.json(link);
    } catch (error) {
      console.error("Error fetching self-review link:", error);
      res.status(500).json({ error: "リンクの取得に失敗しました" });
    }
  });

  app.get("/api/self-review/:token", async (req, res) => {
    try {
      const link = await storage.getSelfReviewLinkByToken(req.params.token);
      if (!link) {
        return res.status(404).json({ error: "無効なリンクです" });
      }

      const problemWithBlocks = await storage.getProblemWithBlocks(link.problemId);
      if (!problemWithBlocks) {
        return res.status(404).json({ error: "問題が見つかりません" });
      }

      const problem = await storage.getProblem(link.problemId);
      const chapter = problem ? await storage.getChapter(problem.chapterId) : null;

      res.json({
        problemTitle: problemWithBlocks.title,
        chapterTitle: chapter?.title || "",
      });
    } catch (error) {
      console.error("Error fetching self-review data:", error);
      res.status(500).json({ error: "データの取得に失敗しました" });
    }
  });

  // Reachable two ways: an anonymous external link (no session — feedback only,
  // nothing is persisted since there's no user to gate) and, when opened from
  // within the app by a logged-in learner, the same page also records a
  // pass/fail submission that the roadmap uses to gate progress.
  app.post("/api/ai/self-review", async (req: Request, res: Response) => {
    try {
      const parseResult = submitSelfReviewSchema.safeParse(req.body);
      if (!parseResult.success) {
        const errorMessage = parseResult.error.errors[0]?.message || "入力が無効です";
        return res.status(400).json({ error: errorMessage });
      }
      const { token, reviewCode } = parseResult.data;

      const link = await storage.getSelfReviewLinkByToken(token);
      if (!link) {
        return res.status(404).json({ error: "無効なリンクです" });
      }

      const problemWithBlocks = await storage.getProblemWithBlocks(link.problemId);
      if (!problemWithBlocks) {
        return res.status(404).json({ error: "問題が見つかりません" });
      }

      const problemText = problemWithBlocks.blocks
        .filter(b => b.type === "problem")
        .map(b => (b.content as any).text)
        .filter(Boolean)
        .join("\n\n");

      const modelCode = problemWithBlocks.blocks
        .filter(b => b.type === "code")
        .map(b => {
          const content = b.content as any;
          return `// Language: ${content.language}\n${content.code}`;
        })
        .filter(code => code.length > 20)
        .join("\n\n");

      const explanation = problemWithBlocks.blocks
        .filter(b => b.type === "text")
        .map(b => (b.content as any).text)
        .filter(Boolean)
        .join("\n\n");

      let result;
      try {
        result = await runSelfReviewCheck(problemText, modelCode, explanation, reviewCode);
      } catch (error) {
        if (error instanceof AiUnavailableError) {
          return res.status(502).json({ error: error.message });
        }
        throw error;
      }

      const userId = req.session.userId;
      if (userId) {
        const user = await lmsStorage.getUserById(userId);
        // Admins can also take courses (to preview the learner experience), so
        // their self-review attempts are gating-eligible too, not just learners'.
        if (user && (user.role === "learner" || user.role === "admin")) {
          await lmsStorage.createSelfReviewSubmission({
            userId,
            problemId: link.problemId,
            verdict: result.verdict,
            review: result.review,
          });
          if (result.verdict === "pass") {
            await checkAndIssueCertificatesForProblem(userId, link.problemId, user.name);
          }
        }
      }

      res.json(result);
    } catch (error) {
      console.error("セルフレビュー生成エラー:", error);
      res.status(500).json({ error: "セルフレビューの生成に失敗しました" });
    }
  });

  // ============================================
  // AI Icon Generation Route
  // ============================================

  const iconGenerationSchema = z.object({
    title: z.string().min(1, "タイトルが必要です").max(200, "タイトルが長すぎます"),
    genre: z.string().max(100, "ジャンルが長すぎます").optional(),
    colorIndex: z.number().int().min(0).max(5).optional(),
  });

  // Background colors matching card gradients (using primary color as solid background)
  const thumbnailBackgrounds = [
    { color: "#FF8C42", name: "warm orange #FF8C42" },
    { color: "#FF6B9D", name: "soft pink #FF6B9D" },
    { color: "#4A90E2", name: "sky blue #4A90E2" },
    { color: "#9B59B6", name: "lavender purple #9B59B6" },
    { color: "#27AE60", name: "fresh green #27AE60" },
    { color: "#E74C3C", name: "coral red #E74C3C" },
  ];

  function buildIconPrompt(title: string, genre: string | undefined, colorIndex: number | undefined): string {
    const bgColor = thumbnailBackgrounds[(colorIndex ?? 0) % thumbnailBackgrounds.length];
    return `A cute round blob mascot character named "Codey" - a white colored blob with two simple black dot eyes, tiny pink blush circles on cheeks, small stubby arms and legs. Codey is doing an activity related to "${title}"${genre ? ` (${genre})` : ""}. Consistent character design: same white blob body, same facial features. Only the pose, accessories, and small outfit details change based on the topic. IMPORTANT LAYOUT: The character should be positioned in the LOWER HALF of the image, leaving the TOP 30-40% of the image as EMPTY SPACE. The character should be medium-sized (about 50-60% of the image width). Background: solid flat ${bgColor.name} color, single uniform color fill, no gradients, no patterns. Flat vector illustration, kawaii Japanese style, clean lines, soft shadows, no text no words no letters.`;
  }

  // Returns the icon generation prompt text without calling the AI (for manual use elsewhere)
  app.post("/api/ai/icon-prompt", ...requireAdmin, (req, res) => {
    const parseResult = iconGenerationSchema.safeParse(req.body);
    if (!parseResult.success) {
      const errorMessage = parseResult.error.errors[0]?.message || "入力が無効です";
      return res.status(400).json({ error: errorMessage });
    }
    const { title, genre, colorIndex } = parseResult.data;
    res.json({ prompt: buildIconPrompt(title, genre, colorIndex) });
  });

  // Regenerate all chapter icons (for remix/migration)
  app.post("/api/ai/regenerate-all-icons", ...requireAdmin, async (req, res) => {
    try {
      const chapters = await storage.getChapters();
      const results: { id: string; title: string; success: boolean; iconUrl?: string; error?: string }[] = [];

      for (const chapter of chapters) {
        try {
          const prompt = buildIconPrompt(chapter.title, chapter.genre ?? undefined, chapter.colorIndex ?? undefined);

          const response = await imageAi.models.generateContent({
            model: "gemini-2.5-flash-image",
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            config: {
              responseModalities: [Modality.TEXT, Modality.IMAGE],
            },
          });

          const candidate = response.candidates?.[0];
          const imagePart = candidate?.content?.parts?.find((part: any) => part.inlineData);

          if (!imagePart?.inlineData?.data) {
            results.push({ id: chapter.id, title: chapter.title, success: false, error: "No image generated" });
            continue;
          }

          const imageBytes = imagePart.inlineData.data;

          // Save to object storage
          const objectId = randomUUID();
          const buffer = Buffer.from(imageBytes, "base64");
          const iconUrl = await objectStorageService.uploadBuffer(
            buffer,
            `icon-${objectId}.png`,
            "image/png"
          );

          // Update chapter in database
          await storage.updateChapter(chapter.id, { icon: iconUrl });

          results.push({ id: chapter.id, title: chapter.title, success: true, iconUrl });
          console.log(`Regenerated icon for chapter: ${chapter.title}`);
        } catch (error: any) {
          console.error(`Failed to regenerate icon for chapter ${chapter.title}:`, error);
          results.push({ id: chapter.id, title: chapter.title, success: false, error: error.message });
        }
      }

      res.json({ results });
    } catch (error) {
      console.error("Icon regeneration error:", error);
      res.status(500).json({ error: "アイコンの再生成に失敗しました" });
    }
  });

  app.post("/api/ai/generate-icon", ...requireAdmin, async (req, res) => {
    try {
      const parseResult = iconGenerationSchema.safeParse(req.body);
      if (!parseResult.success) {
        const errorMessage = parseResult.error.errors[0]?.message || "入力が無効です";
        return res.status(400).json({ error: errorMessage });
      }
      const { title, genre, colorIndex } = parseResult.data;

      const prompt = buildIconPrompt(title, genre, colorIndex);

      const response = await imageAi.models.generateContent({
        model: "gemini-2.5-flash-image",
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: {
          responseModalities: [Modality.TEXT, Modality.IMAGE],
        },
      });

      const candidate = response.candidates?.[0];
      const imagePart = candidate?.content?.parts?.find((part: any) => part.inlineData);

      if (!imagePart?.inlineData?.data) {
        return res.status(500).json({ error: "アイコンの生成に失敗しました" });
      }

      const imageBytes = imagePart.inlineData.data;

      // Save to object storage
      const objectId = randomUUID();
      const buffer = Buffer.from(imageBytes, "base64");
      const iconUrl = await objectStorageService.uploadBuffer(
        buffer,
        `icon-${objectId}.png`,
        "image/png"
      );

      res.json({ iconUrl });
    } catch (error) {
      console.error("AIアイコン生成エラー:", error);
      res.status(500).json({ error: "AIアイコンの生成に失敗しました" });
    }
  });
}
