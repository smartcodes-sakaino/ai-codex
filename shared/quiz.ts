// Shared helpers for the 選択式クイズ block. Grading is a plain comparison of
// the chosen choice index against the stored answer — no AI call — so the
// result is the same every time and doesn't depend on an external API.
import type { Block, QuizBlockContent, QuizQuestion } from "./schema";

export const CHOICE_LABELS = ["A", "B", "C", "D", "E", "F"];

export function choiceLabel(index: number): string {
  return CHOICE_LABELS[index] ?? String(index + 1);
}

/** All quiz questions on a page, in block order (normally one quiz block). */
export function quizQuestionsOf(blocks: Pick<Block, "type" | "content">[]): QuizQuestion[] {
  return blocks
    .filter((b) => b.type === "quiz")
    .flatMap((b) => (b.content as QuizBlockContent).questions ?? []);
}

/**
 * The submission is stored as readable text ("Q1: C" per line) so that the
 * existing submission history and the admin progress dialog can show it as-is.
 */
export function formatQuizAnswers(selections: (number | null)[]): string {
  return selections
    .map((sel, i) => `Q${i + 1}: ${sel === null || sel === undefined ? "-" : choiceLabel(sel)}`)
    .join("\n");
}

export function parseQuizAnswers(text: string, questionCount: number): (number | null)[] {
  const result: (number | null)[] = Array.from({ length: questionCount }, () => null);
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^Q(\d+)\s*[:：]\s*([A-Za-z])\s*$/);
    if (!m) continue;
    const q = Number(m[1]) - 1;
    const idx = CHOICE_LABELS.indexOf(m[2].toUpperCase());
    if (q >= 0 && q < questionCount && idx >= 0) result[q] = idx;
  }
  return result;
}

export interface QuizGradeResult {
  verdict: "pass" | "fail";
  summary: string;
  good: string;
  improve: string;
  mustFix: string;
}

/**
 * Pass only when every question is correct. A wrong answer is reported by
 * question number only — the correct choice and the explanation are shown
 * once everything is correct, so learners find the answer themselves.
 */
export function gradeQuiz(questions: QuizQuestion[], submitted: string): QuizGradeResult {
  const selections = parseQuizAnswers(submitted, questions.length);
  const wrong = questions
    .map((q, i) => (selections[i] === q.answer ? null : i + 1))
    .filter((n): n is number => n !== null);
  const correctCount = questions.length - wrong.length;

  if (wrong.length === 0) {
    const explanations = questions
      .map((q, i) => {
        const head = `Q${i + 1}. 正解：${choiceLabel(q.answer)}`;
        return q.explanation.trim() ? `${head}\n${q.explanation.trim()}` : head;
      })
      .join("\n\n");
    return {
      verdict: "pass",
      summary: `全問正解です！（${questions.length}問中${correctCount}問）`,
      good: explanations,
      improve: "",
      mustFix: "",
    };
  }

  return {
    verdict: "fail",
    summary: `${questions.length}問中${correctCount}問正解です。全問正解で合格です。`,
    good: "",
    improve: "",
    mustFix: `${wrong.map((n) => `Q${n}`).join("・")} をもう一度考えてみましょう。動画や授業を見直すと、手がかりが見つかります。`,
  };
}

/** The learner-facing copy of a quiz block: no answers, no explanations. */
export function stripQuizAnswers(content: QuizBlockContent): QuizBlockContent {
  return {
    questions: (content.questions ?? []).map((q) => ({ text: q.text, choices: q.choices, answer: -1, explanation: "" })),
  };
}
