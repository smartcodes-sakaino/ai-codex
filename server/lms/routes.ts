import type { Express, Request, Response } from "express";
import {
  insertUserSchema,
  updateUserSchema,
  insertGroupSchema,
  insertCourseSchema,
  insertSettingsSchema,
  loginSchema,
  changePasswordSchema,
  submitAnswerSchema,
  updateVideoProgressSchema,
  askAiQuestionSchema,
  updateLearnerMonitoringSchema,
} from "@shared/schema";
import { lmsStorage } from "./storage";
import { hashPassword, verifyPassword, generateTempPassword, requireAuth, requireRole, type AuthedRequest } from "./auth";
import { getRoadmap, getAdminViewRoadmap, getCourseProgress, assertProblemIsCurrent, checkAndIssueCertificatesForProblem } from "./roadmap";
import { runLmsCheck, runAiQuestion, AiUnavailableError, type LmsCheckResult } from "./aiCheck";
import { objectStorageService } from "./certificate";
import { extractSelfManualSheet } from "./selfManual";
import { selfManualVariant } from "@shared/selfManual";
import { quizQuestionsOf, gradeQuiz, choiceLabel } from "@shared/quiz";
import { exportCourseProgress } from "./export";
import { storage } from "../storage";
import { getStagnation, countStagnantLearners, runStagnationCheck } from "./stagnation";
import { timingSafeEqual } from "crypto";

// The password hash never leaves the server. tempPassword stays: the admin
// member list shows it on purpose so the admin can hand it to a new member.
function withoutPasswordHash<T extends { passwordHash?: unknown }>(user: T): Omit<T, "passwordHash"> {
  const { passwordHash: _hash, ...rest } = user;
  return rest;
}

export function registerLmsRoutes(app: Express): void {
  const requireAdmin = [requireAuth, requireRole("admin")] as const;
  // Admins can also take courses (e.g. to preview content as a learner would
  // see it), so this accepts either role rather than "learner" only.
  const requireLearner = [requireAuth, requireRole(["learner", "admin"])] as const;

  // ============================================
  // Auth
  // ============================================

  app.post("/api/auth/login", async (req: Request, res: Response) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "入力が無効です" });
    }
    const user = await lmsStorage.getUserByEmail(parsed.data.email);
    const genericError = { error: "メールアドレスまたはパスワードが正しくありません" };
    if (!user) {
      return res.status(401).json(genericError);
    }
    const valid = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!valid) {
      return res.status(401).json(genericError);
    }
    if (!user.isActive) {
      return res.status(403).json({ error: "このアカウントは無効化されています。管理者にお問い合わせください" });
    }
    req.session.userId = user.id;
    // Saved explicitly (rather than relying on the implicit save-on-response-end)
    // so that a session store failure surfaces as an error instead of silently
    // sending a Set-Cookie for a session that was never actually persisted.
    req.session.save((err) => {
      if (err) {
        console.error("Session save error:", err);
        return res.status(500).json({ error: "セッションの保存に失敗しました" });
      }
      res.json({ id: user.id, name: user.name, email: user.email, role: user.role, mustChangePassword: !!user.tempPassword });
    });
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy(() => {
      res.status(204).send();
    });
  });

  app.get("/api/auth/me", requireAuth, async (req: AuthedRequest, res: Response) => {
    const u = req.user!;
    res.json({ id: u.id, name: u.name, email: u.email, role: u.role, mustChangePassword: !!u.tempPassword });
  });

  // Available to any logged-in user (admin or learner) — both start from an
  // admin-generated temp password, and this is also how mustChangePassword
  // gets cleared after a forced first-login change.
  app.post("/api/auth/change-password", requireAuth, async (req: AuthedRequest, res: Response) => {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
    }
    const user = req.user!;
    const valid = await verifyPassword(parsed.data.currentPassword, user.passwordHash);
    if (!valid) {
      return res.status(400).json({ error: "現在のパスワードが正しくありません" });
    }
    const passwordHash = await hashPassword(parsed.data.newPassword);
    const updated = await lmsStorage.setPassword(user.id, passwordHash);
    if (!updated) {
      return res.status(404).json({ error: "ユーザーが見つかりません" });
    }
    res.json({ id: updated.id, name: updated.name, email: updated.email, role: updated.role, mustChangePassword: false });
  });

  // ============================================
  // Admin: Users
  // ============================================

  app.get("/api/admin/users", ...requireAdmin, async (_req, res) => {
    res.json((await lmsStorage.getUsers()).map(withoutPasswordHash));
  });

  app.post("/api/admin/users", ...requireAdmin, async (req: Request, res: Response) => {
    const parsed = insertUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
    }
    const existing = await lmsStorage.getUserByEmail(parsed.data.email);
    if (existing) {
      return res.status(400).json({ error: "このメールアドレスは既に登録されています" });
    }
    const tempPassword = generateTempPassword();
    const passwordHash = await hashPassword(tempPassword);
    const user = await lmsStorage.createUser({
      name: parsed.data.name,
      email: parsed.data.email,
      role: "learner",
      passwordHash,
      tempPassword,
      groupIds: parsed.data.groupIds,
    });
    res.status(201).json(withoutPasswordHash({ ...user, groupIds: parsed.data.groupIds }));
  });

  app.post<{ id: string }>("/api/admin/users/:id/regenerate-password", ...requireAdmin, async (req: Request, res: Response) => {
    const tempPassword = generateTempPassword();
    const passwordHash = await hashPassword(tempPassword);
    const updated = await lmsStorage.regeneratePassword((req.params.id as string), passwordHash, tempPassword);
    if (!updated) {
      return res.status(404).json({ error: "ユーザーが見つかりません" });
    }
    res.json(withoutPasswordHash(updated));
  });

  app.patch<{ id: string }>("/api/admin/users/:id", ...requireAdmin, async (req: AuthedRequest, res: Response) => {
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
    }
    const userId = req.params.id as string;

    if (parsed.data.email) {
      const existing = await lmsStorage.getUserByEmail(parsed.data.email);
      if (existing && existing.id !== userId) {
        return res.status(400).json({ error: "このメールアドレスは既に登録されています" });
      }
    }

    if (parsed.data.isActive === false && userId === req.user!.id) {
      return res.status(400).json({ error: "自分自身を無効化することはできません" });
    }
    if (parsed.data.role === "learner" && userId === req.user!.id) {
      return res.status(400).json({ error: "自分自身の権限を変更することはできません" });
    }

    // Guard against a role or isActive change leaving zero admins able to
    // reach this very panel — checked as one combined "will this user still
    // count as an active admin afterward?" rather than field-by-field, since
    // a single request can carry both at once.
    const target = await lmsStorage.getUserById(userId);
    if (!target) {
      return res.status(404).json({ error: "ユーザーが見つかりません" });
    }
    const wasActiveAdmin = target.role === "admin" && target.isActive;
    const staysAdmin = parsed.data.role === undefined ? target.role === "admin" : parsed.data.role === "admin";
    const staysActive = parsed.data.isActive === undefined ? target.isActive : parsed.data.isActive;
    if (wasActiveAdmin && !(staysAdmin && staysActive)) {
      const otherActiveAdmins = await lmsStorage.countActiveAdmins(userId);
      if (otherActiveAdmins === 0) {
        return res.status(400).json({ error: "管理者が0人になるため、この操作はできません" });
      }
    }

    const updated = await lmsStorage.updateUser(userId, parsed.data);
    if (!updated) {
      return res.status(404).json({ error: "ユーザーが見つかりません" });
    }
    res.json(withoutPasswordHash(updated));
  });

  // Permanent deletion — distinct from PATCH isActive:false, which is
  // reversible. Same self/zero-admin guards as the PATCH route above, since
  // deleting an active admin is just as capable of locking everyone out.
  app.delete<{ id: string }>("/api/admin/users/:id", ...requireAdmin, async (req: AuthedRequest, res: Response) => {
    const userId = req.params.id as string;

    if (userId === req.user!.id) {
      return res.status(400).json({ error: "自分自身を削除することはできません" });
    }

    const target = await lmsStorage.getUserById(userId);
    if (!target) {
      return res.status(404).json({ error: "ユーザーが見つかりません" });
    }

    if (target.role === "admin" && target.isActive) {
      const otherActiveAdmins = await lmsStorage.countActiveAdmins(userId);
      if (otherActiveAdmins === 0) {
        return res.status(400).json({ error: "管理者が0人になるため、この操作はできません" });
      }
    }

    await lmsStorage.deleteUser(userId);
    res.status(204).send();
  });

  // ============================================
  // Admin: Groups
  // ============================================

  app.get("/api/admin/groups", ...requireAdmin, async (_req, res) => {
    res.json(await lmsStorage.getGroups());
  });

  app.post("/api/admin/groups", ...requireAdmin, async (req: Request, res: Response) => {
    const parsed = insertGroupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
    }
    res.status(201).json(await lmsStorage.createGroup(parsed.data.name));
  });

  app.delete<{ id: string }>("/api/admin/groups/:id", ...requireAdmin, async (req: Request, res: Response) => {
    await lmsStorage.deleteGroup((req.params.id as string));
    res.status(204).send();
  });

  // ============================================
  // Admin: Courses
  // ============================================

  app.get("/api/admin/courses", ...requireAdmin, async (_req, res) => {
    res.json(await lmsStorage.getCourses());
  });

  // "Admin view" — an instructor-facing read of a course's full content
  // (every problem, unassigned or not, always unlocked) for teaching prep,
  // as opposed to /api/my/courses which is a specific learner's assigned,
  // gated progress.
  app.get<{ id: string }>("/api/admin/view/courses/:id/roadmap", ...requireAdmin, async (req: Request, res: Response) => {
    res.json(await getAdminViewRoadmap(req.params.id as string));
  });

  app.post("/api/admin/courses", ...requireAdmin, async (req: Request, res: Response) => {
    const parsed = insertCourseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
    }
    const course = await lmsStorage.createCourse(parsed.data);
    res.status(201).json(course);
  });

  app.patch<{ id: string }>("/api/admin/courses/:id", ...requireAdmin, async (req: Request, res: Response) => {
    const parsed = insertCourseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
    }
    const course = await lmsStorage.updateCourse((req.params.id as string), parsed.data);
    if (!course) {
      return res.status(404).json({ error: "コースが見つかりません" });
    }
    res.json(course);
  });

  app.get<{ id: string }>("/api/admin/courses/:id", ...requireAdmin, async (req: Request, res: Response) => {
    const course = await lmsStorage.getCourse((req.params.id as string));
    if (!course) {
      return res.status(404).json({ error: "コースが見つかりません" });
    }
    res.json(course);
  });

  app.delete<{ id: string }>("/api/admin/courses/:id", ...requireAdmin, async (req: Request, res: Response) => {
    await lmsStorage.deleteCourse((req.params.id as string));
    res.status(204).send();
  });

  // ============================================
  // Admin: Progress
  // ============================================

  app.get<{ id: string }>("/api/admin/courses/:id/progress", ...requireAdmin, async (req: Request, res: Response) => {
    const course = await lmsStorage.getCourse((req.params.id as string));
    if (!course) {
      return res.status(404).json({ error: "コースが見つかりません" });
    }
    const learners = await lmsStorage.usersForCourse(course.id);
    const summaries = await Promise.all(
      learners.map(async (u) => {
        const [progress, stagnation] = await Promise.all([getCourseProgress(u.id, course.id), getStagnation(u)]);
        return {
          userId: u.id,
          name: u.name,
          email: u.email,
          ...progress,
          learnerStatus: u.learnerStatus,
          slackChannelId: u.slackChannelId,
          stagnant: stagnation.stagnant,
          lastActivityDate: stagnation.lastActivityDate,
          daysIdle: stagnation.daysIdle,
        };
      })
    );
    res.json(summaries);
  });

  app.get<{ id: string; userId: string }>("/api/admin/courses/:id/progress/:userId", ...requireAdmin, async (req: Request, res: Response) => {
    const roadmap = await getRoadmap((req.params.userId as string), (req.params.id as string));
    const details = await Promise.all(
      roadmap.map(async (item) => ({
        ...item,
        submissions: await lmsStorage.getSubmissionsFor((req.params.userId as string), (req.params.id as string), item.problemId),
        aiQuestionCount: await lmsStorage.getAiQuestionCountFor((req.params.userId as string), item.problemId),
      }))
    );
    res.json(details);
  });

  // Learner-level status ("active" / "pend") and Slack channel, edited inline
  // on the progress page.
  app.patch<{ id: string }>("/api/admin/users/:id/monitoring", ...requireAdmin, async (req: Request, res: Response) => {
    const parsed = updateLearnerMonitoringSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
    }
    const updated = await lmsStorage.updateLearnerMonitoring(req.params.id as string, parsed.data);
    if (!updated) {
      return res.status(404).json({ error: "ユーザーが見つかりません" });
    }
    res.json({ learnerStatus: updated.learnerStatus, slackChannelId: updated.slackChannelId });
  });

  // Drives the notification badge on the admin nav's 進捗確認 item.
  app.get("/api/admin/stagnation-count", ...requireAdmin, async (_req, res) => {
    res.json({ count: await countStagnantLearners() });
  });

  app.post<{ id: string }>("/api/admin/courses/:id/export", ...requireAdmin, async (req: Request, res: Response) => {
    try {
      const course = await lmsStorage.getCourse((req.params.id as string));
      if (!course) {
        return res.status(404).json({ error: "コースが見つかりません" });
      }
      const result = await exportCourseProgress(course);
      res.json(result);
    } catch (error) {
      console.error("Export error:", error);
      res.status(500).json({ error: "エクスポートに失敗しました。Google Sheets APIが有効化・権限設定されているか確認してください" });
    }
  });

  // ============================================
  // Cron: nightly stagnation check (called by GitHub Actions at 00:00 JST)
  // ============================================

  app.post("/api/cron/stagnation-check", async (req: Request, res: Response) => {
    const secret = process.env.CRON_SECRET;
    if (!secret) {
      return res.status(503).json({ error: "CRON_SECRET is not configured" });
    }
    const given = Buffer.from(req.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
    const expected = Buffer.from(secret);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    res.json(await runStagnationCheck());
  });

  // ============================================
  // Admin: Settings
  // ============================================

  app.get("/api/admin/settings", ...requireAdmin, async (_req, res) => {
    res.json(await lmsStorage.getSettings());
  });

  app.patch("/api/admin/settings", ...requireAdmin, async (req: Request, res: Response) => {
    const parsed = insertSettingsSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "入力が無効です" });
    }
    res.json(await lmsStorage.updateSettings(parsed.data));
  });

  // ============================================
  // Learner: My courses / roadmap / submissions / certificate
  // ============================================

  app.get("/api/my/courses", ...requireLearner, async (req: AuthedRequest, res: Response) => {
    const courses = await lmsStorage.coursesForUser(req.user!.id);
    const withProgress = await Promise.all(
      courses.map(async (c) => ({ ...c, progress: await getCourseProgress(req.user!.id, c.id) }))
    );
    res.json(withProgress);
  });

  app.get<{ id: string }>("/api/my/courses/:id/roadmap", ...requireLearner, async (req: AuthedRequest, res: Response) => {
    res.json(await getRoadmap(req.user!.id, (req.params.id as string)));
  });

  app.get<{ id: string; problemId: string }>(
    "/api/my/courses/:id/problems/:problemId/submissions",
    ...requireLearner,
    async (req: AuthedRequest, res: Response) => {
      res.json(await lmsStorage.getSubmissionsFor(req.user!.id, (req.params.id as string), (req.params.problemId as string)));
    }
  );

  app.post<{ id: string; problemId: string }>(
    "/api/my/courses/:id/problems/:problemId/submissions",
    ...requireLearner,
    async (req: AuthedRequest, res: Response) => {
      const parsed = submitAnswerSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
      }

      const { id: courseId, problemId } = req.params as { id: string; problemId: string };
      const userId = req.user!.id;

      try {
        await assertProblemIsCurrent(userId, courseId, problemId);
      } catch (error: any) {
        return res.status(400).json({ error: error.message });
      }

      const problem = await storage.getProblem(problemId);
      if (!problem) {
        return res.status(404).json({ error: "問題が見つかりません" });
      }
      const problemWithBlocks = await storage.getProblemWithBlocks(problemId);
      const description =
        problemWithBlocks?.blocks
          .filter((b) => b.type === "problem" || b.type === "video")
          .map((b) => (b.type === "video" ? (b.content as any).description : (b.content as any).text))
          .filter(Boolean)
          .join("\n\n") || "";

      // A problem block can set an exact-match expected answer (e.g. "type
      // 読みました to confirm you've read this") — for those, grading is a
      // plain string comparison, skipping the AI call entirely rather than
      // spending a request on something that was never really a judgment call.
      const expectedAnswer = problemWithBlocks?.blocks
        .filter((b) => b.type === "problem")
        .map((b) => (b.content as any).expectedAnswer as string | undefined)
        .find((a) => a && a.trim().length > 0);

      // A quiz block (選択式クイズ) is graded by comparing the chosen choices
      // with the stored answers — no AI call, so the same answers always get
      // the same result. It takes priority over the other grading modes.
      const quizQuestions = quizQuestionsOf(problemWithBlocks?.blocks ?? []);

      let result: LmsCheckResult;
      if (quizQuestions.length > 0) {
        result = gradeQuiz(quizQuestions, parsed.data.code);
      } else if (expectedAnswer) {
        // The submission input prefixes each block with a "// ===== <lang> ====="
        // header line (combineEntries), so strip those before comparing —
        // otherwise even a correct answer never matches.
        const submitted = parsed.data.code
          .split(/\r?\n/)
          .filter((line) => !/^\/\/ ===== .* =====$/.test(line.trim()))
          .join("\n")
          .trim();
        const matched = submitted === expectedAnswer.trim();
        result = {
          verdict: matched ? "pass" : "fail",
          summary: matched
            ? "入力内容を確認しました。"
            : `入力内容が指定された文字列と一致しませんでした。「${expectedAnswer.trim()}」とそのまま入力して提出してください。`,
          good: "",
          improve: "",
          mustFix: "",
        };
      } else {
        try {
          result = await runLmsCheck(problem.title, description, parsed.data.code);
        } catch (error) {
          if (error instanceof AiUnavailableError) {
            return res.status(502).json({ error: error.message });
          }
          throw error;
        }
      }

      await lmsStorage.createSubmission({
        userId,
        courseId,
        problemId,
        code: parsed.data.code,
        verdict: result.verdict,
        aiSummary: result.summary,
        aiGood: result.good,
        aiImprove: result.improve,
        aiMustFix: result.mustFix,
      });

      let certificateIssued = false;
      if (result.verdict === "pass") {
        const progressBefore = await lmsStorage.getCertificate(userId, courseId);
        await checkAndIssueCertificatesForProblem(userId, problemId, req.user!.name);
        const progressAfter = await lmsStorage.getCertificate(userId, courseId);
        certificateIssued = !progressBefore && !!progressAfter;
      }

      res.json({ ...result, certificateIssued });
    }
  );

  // The "AI question corner" widget — answers only questions relevant to the
  // current problem, with hints rather than the answer itself (enforced by
  // the prompt, not code). Every question is persisted so the count can be
  // shown to admins as part of a learner's progress, even though the learner
  // never sees the count themselves.
  app.post<{ problemId: string }>(
    "/api/my/problems/:problemId/ask",
    ...requireLearner,
    async (req: AuthedRequest, res: Response) => {
      const parsed = askAiQuestionSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
      }

      const problemId = req.params.problemId as string;
      const problem = await storage.getProblem(problemId);
      if (!problem) {
        return res.status(404).json({ error: "問題が見つかりません" });
      }
      const problemWithBlocks = await storage.getProblemWithBlocks(problemId);
      const problemText =
        problemWithBlocks?.blocks
          .filter((b) => b.type === "problem" || b.type === "video")
          .map((b) => (b.type === "video" ? (b.content as any).description : (b.content as any).text))
          .filter(Boolean)
          .join("\n\n") || "";
      // Quiz questions go in without their answers, so the question corner
      // can talk about them but can't hand out the correct choice.
      const quizText = quizQuestionsOf(problemWithBlocks?.blocks ?? [])
        .map((q, i) => [`Q${i + 1}. ${q.text}`, ...q.choices.map((c, j) => `${choiceLabel(j)}. ${c}`)].join("\n"))
        .join("\n\n");
      const modelCode =
        problemWithBlocks?.blocks
          .filter((b) => b.type === "code")
          .map((b) => {
            const content = b.content as any;
            return `// Language: ${content.language}\n${content.code}`;
          })
          .filter((code: string) => code.length > 20)
          .join("\n\n") || "";
      const explanation =
        problemWithBlocks?.blocks
          .filter((b) => b.type === "text")
          .map((b) => (b.content as any).text)
          .filter(Boolean)
          .join("\n\n") || "";

      let answer: string;
      try {
        const fullProblemText = [problemText, quizText].filter(Boolean).join("\n\n");
        answer = await runAiQuestion(`${problem.title}\n${fullProblemText}`, modelCode, explanation, parsed.data.question);
      } catch (error) {
        if (error instanceof AiUnavailableError) {
          return res.status(502).json({ error: error.message });
        }
        throw error;
      }

      await lmsStorage.createAiQuestion({
        userId: req.user!.id,
        problemId,
        question: parsed.data.question,
        answer,
      });

      res.json({ answer });
    }
  );

  app.get<{ id: string }>("/api/my/courses/:id/certificate", ...requireLearner, async (req: AuthedRequest, res: Response) => {
    const cert = await lmsStorage.getCertificate(req.user!.id, (req.params.id as string));
    if (!cert) {
      return res.status(404).json({ error: "修了証はまだ発行されていません" });
    }
    res.json(cert);
  });

  app.get<{ blockId: string }>(
    "/api/my/video-progress/:blockId",
    ...requireLearner,
    async (req: AuthedRequest, res: Response) => {
      const progress = await lmsStorage.getVideoProgress(req.user!.id, (req.params.blockId as string));
      res.json({ positionSeconds: progress?.positionSeconds ?? 0 });
    }
  );

  app.put<{ blockId: string }>(
    "/api/my/video-progress/:blockId",
    ...requireLearner,
    async (req: AuthedRequest, res: Response) => {
      const parsed = updateVideoProgressSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.errors[0]?.message || "入力が無効です" });
      }
      const blockId = req.params.blockId as string;
      const progress = await lmsStorage.upsertVideoProgress(
        req.user!.id,
        blockId,
        Math.floor(parsed.data.positionSeconds),
        parsed.data.completed
      );

      if (progress.completed) {
        const block = await storage.getBlock(blockId);
        if (block) {
          await checkAndIssueCertificatesForProblem(req.user!.id, block.problemId, req.user!.name);
        }
      }

      res.json({ positionSeconds: progress.positionSeconds, completed: progress.completed });
    }
  );

  app.get<{ id: string }>("/api/my/certificates/:id/pdf", ...requireLearner, async (req: AuthedRequest, res: Response) => {
    const cert = await lmsStorage.getCertificateById((req.params.id as string));
    if (!cert || cert.userId !== req.user!.id) {
      return res.status(404).json({ error: "修了証が見つかりません" });
    }
    const fileId = await objectStorageService.getObjectEntityFile(cert.pdfObjectPath);
    await objectStorageService.downloadObject(fileId, req, res);
  });

  // The fields of the learner's 取扱説明書 image, sorted out on demand from their
  // latest passing answer (not stored, so the AI's wording can vary between requests).
  // The browser pours them into the template image and saves it as a PNG.
  app.get<{ id: string; problemId: string }>(
    "/api/my/courses/:id/problems/:problemId/manual-sheet",
    ...requireLearner,
    async (req: AuthedRequest, res: Response) => {
      const { id: courseId, problemId } = req.params as { id: string; problemId: string };
      const variant = selfManualVariant(problemId);
      if (!variant) {
        return res.status(404).json({ error: "この課題では取扱説明書を作れません" });
      }
      const passed = (await lmsStorage.getSubmissionsFor(req.user!.id, courseId, problemId))
        .filter((s) => s.verdict === "pass")
        .sort((a, b) => new Date(a.submittedAt).getTime() - new Date(b.submittedAt).getTime());
      const latest = passed[passed.length - 1];
      if (!latest) {
        return res.status(404).json({ error: "合格した回答が見つかりません" });
      }

      try {
        const sheet = await extractSelfManualSheet(latest.code, variant);
        res.json({ name: req.user!.name, ...sheet });
      } catch (error) {
        if (error instanceof AiUnavailableError) {
          return res.status(502).json({ error: error.message });
        }
        throw error;
      }
    }
  );
}
