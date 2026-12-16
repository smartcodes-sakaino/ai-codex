import { useState, useEffect, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useParams, Link, useLocation } from "wouter";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { LearnerLayout } from "@/components/learner-layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Loader2, FileArchive, ClipboardCheck, FileDown } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { fetchProblemWithBlocks, getSelfReviewLinkByProblemId } from "@/lib/api";
import {
  fetchMyRoadmap,
  fetchMySubmissions,
  fetchVideoProgress,
  saveVideoProgress,
  submitAnswer,
  fetchSelfManualSheet,
  type Submission,
} from "@/lib/lmsApi";
import { selfManualVariant } from "@shared/selfManual";
import { quizQuestionsOf, formatQuizAnswers, parseQuizAnswers, choiceLabel } from "@shared/quiz";
import { renderSelfManualSheet } from "@/lib/selfManualSheet";
import { VideoPlayer } from "@/components/video-player";
import { CodeSubmissionInput } from "@/components/code-submission-input";
import { AiQuestionWidget } from "@/components/ai-question-widget";
import { markdownVideoComponents } from "@/components/markdown-video";
import type { Block, ProblemBlockContent, VideoBlockContent, LessonBlockContent, FileBlockContent } from "@shared/schema";

export default function LearnerProblemPage() {
  const { id: courseId, problemId } = useParams<{ id: string; problemId: string }>();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const [code, setCode] = useState("");

  const { data: problem } = useQuery({
    queryKey: ["/api/problems", problemId],
    queryFn: () => fetchProblemWithBlocks(problemId),
    enabled: !!problemId,
  });

  const { data: roadmap = [] } = useQuery({
    queryKey: ["/api/my/courses", courseId, "roadmap"],
    queryFn: () => fetchMyRoadmap(courseId),
    enabled: !!courseId,
  });

  const { data: submissions = [], isLoading: isSubmissionsLoading } = useQuery({
    queryKey: ["/api/my/courses", courseId, "problems", problemId, "submissions"],
    queryFn: () => fetchMySubmissions(courseId, problemId),
    enabled: !!courseId && !!problemId,
  });

  const [lastResult, setLastResult] = useState<Submission | null>(null);
  const lastSubmittedCode = submissions[submissions.length - 1]?.code;

  useEffect(() => {
    setLastResult(submissions[submissions.length - 1] || null);
  }, [submissions]);

  // Lifted up (rather than owned inside LearnerVideoBlock) so the "次へ" card
  // can show a spinner for the whole round-trip: saving the completion, then
  // waiting for the roadmap refetch it triggers, since canAdvance depends on
  // that fresh roadmap data, not just the save succeeding. A plain boolean
  // (not mutation.isPending/isSuccess) because those flags would keep reading
  // "true" across a later navigation to a different problem — this page
  // component isn't remounted when only the :problemId param changes.
  const [isCheckingVideoGate, setIsCheckingVideoGate] = useState(false);
  useEffect(() => {
    setIsCheckingVideoGate(false);
  }, [problemId]);

  const handleVideoComplete = async (blockId: string, seconds: number) => {
    setIsCheckingVideoGate(true);
    try {
      await saveVideoProgress(blockId, seconds, true);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["/api/my/courses", courseId, "roadmap"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/my/courses"] }),
      ]);
    } catch (err) {
      console.error("Failed to save video completion:", err);
      toast({ title: "動画の完了状態の保存に失敗しました。もう一度お試しください", variant: "destructive" });
    } finally {
      setIsCheckingVideoGate(false);
    }
  };

  const submitMutation = useMutation({
    mutationFn: () => submitAnswer(courseId, problemId, code),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["/api/my/courses", courseId, "problems", problemId, "submissions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/my/courses", courseId, "roadmap"] });
      queryClient.invalidateQueries({ queryKey: ["/api/my/courses"] });
      setLastResult({
        id: "pending",
        code,
        verdict: result.verdict,
        aiSummary: result.summary,
        aiGood: result.good,
        aiImprove: result.improve,
        aiMustFix: result.mustFix,
        attemptNumber: submissions.length + 1,
        submittedAt: new Date().toISOString(),
      });
      toast({ title: result.verdict === "pass" ? "合格しました！" : "不合格でした。フィードバックを確認してください" });
    },
    onError: () => {
      toast({ title: "採点中にエラーが発生しました。もう一度お試しください", variant: "destructive" });
    },
  });

  // The AI summarizing step takes several seconds, so show a spinner, then a
  // preview of the image with a link to save it.
  const [selfManualUrl, setSelfManualUrl] = useState<string | null>(null);
  useEffect(() => () => {
    if (selfManualUrl) URL.revokeObjectURL(selfManualUrl);
  }, [selfManualUrl]);
  const selfManualMutation = useMutation({
    mutationFn: async () => renderSelfManualSheet(await fetchSelfManualSheet(courseId, problemId)),
    onSuccess: (blob) => setSelfManualUrl(URL.createObjectURL(blob)),
    onError: (err: Error) => {
      toast({ title: err.message, variant: "destructive" });
    },
  });
  const canDownloadSelfManual =
    selfManualVariant(problemId) !== undefined &&
    (lastResult?.verdict === "pass" || submissions.some((s) => s.verdict === "pass"));

  // A quiz page shows radio buttons instead of the code input. The questions
  // come without answers (the API strips them); grading happens on the server.
  const quizQuestions = quizQuestionsOf(problem?.blocks ?? []);
  const isQuiz = quizQuestions.length > 0;
  const [quizSelections, setQuizSelections] = useState<(number | null)[]>([]);
  useEffect(() => {
    if (!isQuiz || isSubmissionsLoading) return;
    const restored = lastSubmittedCode
      ? parseQuizAnswers(lastSubmittedCode, quizQuestions.length)
      : quizQuestions.map(() => null);
    setQuizSelections(restored);
    setCode(formatQuizAnswers(restored));
    // Re-seed only when the page or its loaded submissions change, not on every
    // render (quizQuestions is a new array each time).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problemId, isQuiz, isSubmissionsLoading, quizQuestions.length]);
  const selectQuizChoice = (qIndex: number, cIndex: number) => {
    const next = quizQuestions.map((_, i) => (i === qIndex ? cIndex : quizSelections[i] ?? null));
    setQuizSelections(next);
    setCode(formatQuizAnswers(next));
  };
  const allQuizAnswered = isQuiz && quizQuestions.every((_, i) => quizSelections[i] !== null && quizSelections[i] !== undefined);

  const lessonBlocks = problem?.blocks.filter((b) => b.type === "lesson") ?? [];
  const fileBlocks = problem?.blocks.filter((b) => b.type === "file") ?? [];
  const videoBlocks = problem?.blocks.filter((b) => b.type === "video") ?? [];

  const description =
    problem?.blocks
      .filter((b) => b.type === "problem")
      .map((b) => (b.content as ProblemBlockContent).text)
      .filter(Boolean)
      .join("\n\n") || "";

  const { data: selfReviewLink } = useQuery({
    queryKey: ["/api/self-review-links/problem", problemId],
    queryFn: () => getSelfReviewLinkByProblemId(problemId!),
    enabled: !!problemId,
  });

  const currentIndex = roadmap.findIndex((r) => r.problemId === problemId);
  const nextItem = roadmap[currentIndex + 1];
  const gate = roadmap[currentIndex]?.gate;
  // Whether *this specific problem* is actually cleared — driven by whichever
  // gate applies (self-review / video / submission), not just the last code
  // submission's own verdict, since a passing submission doesn't unlock
  // anything when the real gate is a self-review or a fully-watched video.
  const canAdvance = roadmap[currentIndex]?.status === "done";

  return (
    <LearnerLayout title={problem?.title || "問題"} backHref={`/learn/courses/${courseId}`} backLabel="ロードマップへ">
      {fileBlocks.length > 0 && (
        <div className="space-y-2 mb-5">
          {fileBlocks.map((b) => (
            <LearnerFileBlock key={b.id} block={b} />
          ))}
        </div>
      )}

      {lessonBlocks.length > 0 && (
        <div className="space-y-4 mb-5">
          {lessonBlocks.map((b) => (
            <LearnerLessonBlock key={b.id} block={b} />
          ))}
        </div>
      )}

      {videoBlocks.length > 0 && (
        <div className="space-y-5 mb-5">
          {videoBlocks.map((b) => (
            <LearnerVideoBlock key={b.id} block={b} onComplete={handleVideoComplete} />
          ))}
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-5 items-start">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">問題文</CardTitle>
          </CardHeader>
          <CardContent>
            {description && (
              <div className="prose prose-sm dark:prose-invert max-w-none prose-img:rounded-lg mb-4">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{description}</ReactMarkdown>
              </div>
            )}
            {/* Wait for the problem before choosing the input, or a quiz page
                flashes the code input while its blocks are still loading. */}
            {!problem ? (
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            ) : isQuiz ? (
              <div className="space-y-5" data-testid="quiz-form">
                {quizQuestions.map((q, qi) => (
                  <fieldset key={qi} className="space-y-2">
                    <legend className="flex gap-2 text-sm font-medium">
                      <span className="font-bold">Q{qi + 1}.</span>
                      <span className="prose prose-sm dark:prose-invert max-w-none">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{q.text}</ReactMarkdown>
                      </span>
                    </legend>
                    <div className="space-y-1 pl-2">
                      {q.choices.map((c, ci) => (
                        <label
                          key={ci}
                          className={
                            "flex items-start gap-2 rounded-md border px-3 py-2 text-sm cursor-pointer transition-colors " +
                            (quizSelections[qi] === ci ? "border-[#FF8C42] bg-[#FFF4EC]" : "hover:bg-muted/50")
                          }
                        >
                          <input
                            type="radio"
                            name={`quiz-${problemId}-${qi}`}
                            className="mt-1"
                            checked={quizSelections[qi] === ci}
                            onChange={() => selectQuizChoice(qi, ci)}
                            data-testid={`radio-quiz-${qi}-${ci}`}
                          />
                          <span className="font-medium">{choiceLabel(ci)}.</span>
                          <span className="flex-1">{c}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ))}
              </div>
            ) : (
              <div className="space-y-2">
                <Label>回答コード</Label>
                {/* Keyed by problemId (so navigating "次の問題へ" doesn't reuse the same
                    instance and carry over its state) and by whether submissions have
                    loaded yet (so it remounts once with the right initialCode instead of
                    permanently seeding itself empty from before that fetch resolved). */}
                <CodeSubmissionInput
                  key={`${problemId}-${isSubmissionsLoading ? "pending" : "ready"}`}
                  onCodeChange={setCode}
                  initialCode={lastSubmittedCode}
                />
              </div>
            )}
            {gate === "video_quiz" ? (
              <p className="text-xs text-muted-foreground mt-2">
                この問題は、動画を最後まで見て、クイズに全問正解すると次に進めます。
              </p>
            ) : isQuiz && gate === "submission" ? (
              <p className="text-xs text-muted-foreground mt-2">この問題は、クイズに全問正解すると次に進めます。</p>
            ) : (
              gate &&
              gate !== "submission" && (
                <p className="text-xs text-muted-foreground mt-2">
                  {gate === "self_review"
                    ? "この問題は下のセルフレビューに合格すると次に進めます。コード提出は任意の練習です。"
                    : "この問題は動画を最後まで視聴すると次に進めます。コード提出は任意の練習です。"}
                </p>
              )
            )}
            <div className="flex items-center gap-3 mt-3">
              <Button
                className="bg-gradient-to-r from-[#FF8C42] to-[#FFA566] text-white"
                onClick={() => submitMutation.mutate()}
                disabled={submitMutation.isPending || (isQuiz ? !allQuizAnswered : !code.trim())}
                data-testid="button-submit-answer"
              >
                {submitMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                {submissions.length > 0 ? "再提出する" : "提出する"}
              </Button>
              {submissions.length > 0 && (
                <span className="text-xs text-muted-foreground">これまでの挑戦回数: {submissions.length}回</span>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{isQuiz ? "採点結果" : "AIレビュー結果"}</CardTitle>
          </CardHeader>
          <CardContent>
            {!lastResult ? (
              <p className="text-sm text-muted-foreground">
                {isQuiz
                  ? "まだ提出がありません。左のクイズに答えて提出してください。"
                  : "まだ提出がありません。左のフォームからコードを提出してください。"}
              </p>
            ) : isQuiz ? (
              <>
                <div
                  className={
                    "rounded-md px-4 py-3 mb-4 font-bold text-sm " +
                    (lastResult.verdict === "pass" ? "bg-[#E3F5E6] text-[#2F9E44]" : "bg-[#FDECEC] text-[#E03131]")
                  }
                  data-testid="text-verdict"
                >
                  {lastResult.verdict === "pass" ? "✓ 判定: 合格" : "✕ 判定: 不合格"}
                </div>
                <FeedbackSection title="結果" text={lastResult.aiSummary} />
                <FeedbackSection title="見直すところ" text={lastResult.aiMustFix} />
                <FeedbackSection title="解説" text={lastResult.aiGood} />
              </>
            ) : (
              <>
                <div
                  className={
                    "rounded-md px-4 py-3 mb-4 font-bold text-sm " +
                    (lastResult.verdict === "pass"
                      ? "bg-[#E3F5E6] text-[#2F9E44]"
                      : "bg-[#FDECEC] text-[#E03131]")
                  }
                  data-testid="text-verdict"
                >
                  {lastResult.verdict === "pass" ? "✓ 判定: 合格" : "✕ 判定: 不合格"}
                </div>
                <FeedbackSection title="総評" text={lastResult.aiSummary} />
                <FeedbackSection title="良かった点" text={lastResult.aiGood} />
                <FeedbackSection title="改善点" text={lastResult.aiImprove} />
                <FeedbackSection title="修正が必要な点" text={lastResult.aiMustFix} />
              </>
            )}

            {canDownloadSelfManual && (
              <div className="rounded-md border border-[#F2C9A8] bg-[#FFF4EC] px-4 py-3 mb-4">
                <p className="text-sm mb-2">合格した回答から、周りの人に渡せる取扱説明書の画像を作れます。</p>
                <Button
                  variant="outline"
                  className="gap-2"
                  onClick={() => selfManualMutation.mutate()}
                  disabled={selfManualMutation.isPending}
                  data-testid="button-create-self-manual"
                >
                  {selfManualMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileDown className="h-4 w-4" />}
                  {selfManualMutation.isPending ? "まとめています..." : selfManualUrl ? "もう一度作る" : "取扱説明書の画像を作る"}
                </Button>
                {selfManualUrl && (
                  <div className="mt-3">
                    <img src={selfManualUrl} alt="自分の取扱説明書" className="w-full max-w-sm rounded border" data-testid="img-self-manual" />
                    <a href={selfManualUrl} download="自分の取扱説明書.png" className="inline-block mt-2" data-testid="link-save-self-manual">
                      <Button size="sm" className="gap-2 bg-gradient-to-r from-[#FF8C42] to-[#FFA566] text-white">
                        <FileDown className="h-4 w-4" />
                        画像を保存する
                      </Button>
                    </a>
                  </div>
                )}
              </div>
            )}

            {/* Outside the lastResult branch on purpose: a video- or
                self-review-gated problem can become "done" with no code
                submission at all (submitting is optional practice there),
                so this must not depend on lastResult being set. */}
            {isCheckingVideoGate ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground mt-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                視聴の完了を確認しています...
              </div>
            ) : (
              canAdvance &&
              (nextItem ? (
                <Link href={`/learn/courses/${courseId}/problems/${nextItem.problemId}`}>
                  <Button className="mt-2 bg-gradient-to-r from-[#FF8C42] to-[#FFA566] text-white" data-testid="button-next-problem">
                    次の問題へ →
                  </Button>
                </Link>
              ) : (
                <Button
                  className="mt-2 bg-gradient-to-r from-[#FF8C42] to-[#FFA566] text-white"
                  onClick={() => navigate(`/learn/courses/${courseId}/certificate`)}
                  data-testid="button-view-certificate-from-problem"
                >
                  修了証を見る 🎓
                </Button>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      {selfReviewLink && (
        <Card className="mt-5">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <ClipboardCheck className="h-4 w-4" />
              セルフレビュー
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground mb-3">
              コードを提出してAIによるセルフレビューを受けましょう。
              {gate === "self_review" && "合格すると次に進めます。"}
            </p>
            <Link href={`/self-review/${selfReviewLink.token}`}>
              <Button variant="outline" className="gap-2" data-testid="button-go-to-self-review">
                <ClipboardCheck className="h-4 w-4" />
                セルフレビューを行う
              </Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {problemId && <AiQuestionWidget problemId={problemId} />}
    </LearnerLayout>
  );
}

function LearnerLessonBlock({ block }: { block: Block }) {
  const content = block.content as LessonBlockContent;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{content.title || "授業"}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="prose prose-sm dark:prose-invert max-w-none prose-img:rounded-lg">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownVideoComponents}>
            {content.markdown || ""}
          </ReactMarkdown>
        </div>
      </CardContent>
    </Card>
  );
}

function LearnerFileBlock({ block }: { block: Block }) {
  const content = block.content as FileBlockContent;
  if (!content.fileObjectPath) return null;
  return (
    <a
      href={content.fileObjectPath}
      download={content.fileName}
      className="flex items-center gap-2 text-sm rounded-md border p-3 hover-elevate"
      data-testid={`link-download-file-${block.id}`}
    >
      <FileArchive className="h-4 w-4 flex-shrink-0" />
      <span className="truncate">{content.title || content.fileName || "ファイルをダウンロード"}</span>
    </a>
  );
}

function LearnerVideoBlock({ block, onComplete }: { block: Block; onComplete: (blockId: string, seconds: number) => void }) {
  const v = block.content as VideoBlockContent;
  const lastPositionRef = useRef(0);

  const { data: initialTime } = useQuery({
    queryKey: ["/api/my/video-progress", block.id],
    queryFn: () => fetchVideoProgress(block.id),
  });

  return (
    <Card>
      <CardContent className="pt-6 space-y-3">
        {v.title && <h3 className="text-lg font-semibold">{v.title}</h3>}
        {v.videoObjectPath && (
          <VideoPlayer
            src={v.videoObjectPath}
            title={v.title}
            className="max-w-4xl mx-auto"
            initialTime={initialTime}
            onProgress={(seconds) => {
              lastPositionRef.current = seconds;
              saveVideoProgress(block.id, seconds).catch((err) => console.error("Failed to save video progress:", err));
            }}
            onComplete={() => onComplete(block.id, lastPositionRef.current)}
          />
        )}
        {v.description && <p className="text-sm whitespace-pre-wrap leading-relaxed">{v.description}</p>}
      </CardContent>
    </Card>
  );
}

function FeedbackSection({ title, text }: { title: string; text?: string | null }) {
  if (!text) return null;
  return (
    <div className="mb-3">
      <h4 className="text-xs font-bold text-muted-foreground uppercase mb-1">{title}</h4>
      <p className="text-sm whitespace-pre-wrap">{text}</p>
    </div>
  );
}
