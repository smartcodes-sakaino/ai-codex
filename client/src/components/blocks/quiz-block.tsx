import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Trash2, GripVertical, Plus, X, CheckCircle2, AlertTriangle } from "lucide-react";
import type { Block, QuizBlockContent, QuizQuestion } from "@shared/schema";
import { choiceLabel } from "@shared/quiz";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

interface QuizBlockProps {
  block: Block;
  editMode: boolean;
  onUpdate: (content: QuizBlockContent) => void;
  onDelete: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  isFirst: boolean;
  isLast: boolean;
}

const MIN_CHOICES = 2;
const MAX_CHOICES = 6;

export function newQuizQuestion(): QuizQuestion {
  return { text: "", choices: ["", "", "", ""], answer: 0, explanation: "" };
}

// Problems an admin should fix before saving; the quiz still saves, but a
// learner can't pass a question whose answer points at a blank choice.
function questionWarnings(q: QuizQuestion): string[] {
  const warnings: string[] = [];
  if (!q.text.trim()) warnings.push("問題文が空です");
  if (q.choices.some((c) => !c.trim())) warnings.push("空の選択肢があります");
  if (q.answer < 0 || q.answer >= q.choices.length) warnings.push("正解が選ばれていません");
  return warnings;
}

export function QuizBlock({ block, editMode, onUpdate, onDelete, onMoveUp, onMoveDown, isFirst, isLast }: QuizBlockProps) {
  const content = block.content as QuizBlockContent;
  const questions = content.questions ?? [];

  const updateQuestion = (index: number, patch: Partial<QuizQuestion>) => {
    onUpdate({ questions: questions.map((q, i) => (i === index ? { ...q, ...patch } : q)) });
  };

  const removeQuestion = (index: number) => {
    onUpdate({ questions: questions.filter((_, i) => i !== index) });
  };

  const updateChoice = (qIndex: number, cIndex: number, value: string) => {
    const q = questions[qIndex];
    updateQuestion(qIndex, { choices: q.choices.map((c, i) => (i === cIndex ? value : c)) });
  };

  const addChoice = (qIndex: number) => {
    const q = questions[qIndex];
    if (q.choices.length >= MAX_CHOICES) return;
    updateQuestion(qIndex, { choices: [...q.choices, ""] });
  };

  const removeChoice = (qIndex: number, cIndex: number) => {
    const q = questions[qIndex];
    if (q.choices.length <= MIN_CHOICES) return;
    const choices = q.choices.filter((_, i) => i !== cIndex);
    // Keep the answer pointing at the same choice after the list shifts.
    let answer = q.answer;
    if (cIndex === q.answer) answer = 0;
    else if (cIndex < q.answer) answer = q.answer - 1;
    updateQuestion(qIndex, { choices, answer });
  };

  const header = (title: string) => (
    <div className="flex items-center gap-2 text-rose-700 dark:text-rose-400">
      {editMode && <GripVertical className="h-4 w-4 cursor-grab" />}
      <span className="text-sm font-medium">{title}</span>
      <span className="text-xs text-muted-foreground">（AIを使わず、選んだ記号で採点・全問正解で合格）</span>
    </div>
  );

  const cardClass =
    "bg-gradient-to-r from-rose-50 to-rose-100 dark:from-rose-950/20 dark:to-rose-900/20 border-rose-200 dark:border-rose-800";

  if (!editMode) {
    return (
      <Card className={cardClass}>
        <CardHeader className="pb-2">{header("選択式クイズ")}</CardHeader>
        <CardContent className="space-y-5">
          {questions.length === 0 && <p className="text-sm text-muted-foreground">問題がまだありません</p>}
          {questions.map((q, qi) => (
            <div key={qi} className="space-y-2" data-testid={`quiz-question-${block.id}-${qi}`}>
              <div className="flex gap-2">
                <span className="font-bold">Q{qi + 1}.</span>
                <div className="prose prose-sm dark:prose-invert max-w-none">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{q.text || "（問題文なし）"}</ReactMarkdown>
                </div>
              </div>
              <ul className="space-y-1 pl-6">
                {q.choices.map((c, ci) => (
                  <li
                    key={ci}
                    className={"text-sm flex items-start gap-2 " + (ci === q.answer ? "font-bold text-[#2F9E44]" : "")}
                  >
                    <span>{choiceLabel(ci)}.</span>
                    <span className="flex-1">{c}</span>
                    {ci === q.answer && <CheckCircle2 className="h-4 w-4 flex-shrink-0" />}
                  </li>
                ))}
              </ul>
              {q.explanation && (
                <p className="text-sm text-muted-foreground whitespace-pre-wrap pl-6">解説：{q.explanation}</p>
              )}
              {questionWarnings(q).length > 0 && (
                <p className="text-xs text-amber-600 flex items-center gap-1 pl-6">
                  <AlertTriangle className="h-3 w-3" />
                  {questionWarnings(q).join("／")}
                </p>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className={cardClass}>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          {header("選択式クイズブロック")}
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="icon" onClick={onMoveUp} disabled={isFirst} className="h-8 w-8" data-testid={`button-block-up-${block.id}`}>
              <span className="text-xs">↑</span>
            </Button>
            <Button variant="ghost" size="icon" onClick={onMoveDown} disabled={isLast} className="h-8 w-8" data-testid={`button-block-down-${block.id}`}>
              <span className="text-xs">↓</span>
            </Button>
            <Button variant="ghost" size="icon" onClick={onDelete} className="h-8 w-8 text-destructive" data-testid={`button-delete-block-${block.id}`}>
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        <p className="text-xs text-muted-foreground">
          受講者には問題文と選択肢だけが表示されます。正解と解説は、全問正解したあとに表示されます。動画ブロックと同じページに置くと、「動画を最後まで見る」と「全問正解」の両方で次に進めます。
        </p>
        {questions.map((q, qi) => (
          <div key={qi} className="rounded-md border bg-background/60 p-4 space-y-3" data-testid={`quiz-edit-question-${block.id}-${qi}`}>
            <div className="flex items-center justify-between">
              <Label className="font-bold">Q{qi + 1}</Label>
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive h-7"
                onClick={() => removeQuestion(qi)}
                data-testid={`button-remove-question-${block.id}-${qi}`}
              >
                <Trash2 className="h-3 w-3 mr-1" />
                この問題を削除
              </Button>
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">問題文（Markdown）</Label>
              <Textarea
                value={q.text}
                onChange={(e) => updateQuestion(qi, { text: e.target.value })}
                className="min-h-[70px]"
                placeholder="例: 次のうち、無料プランでもできるものはどれですか。"
                data-testid={`textarea-quiz-text-${block.id}-${qi}`}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">選択肢（左の丸で正解を選ぶ）</Label>
              {q.choices.map((c, ci) => (
                <div key={ci} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name={`quiz-answer-${block.id}-${qi}`}
                    checked={q.answer === ci}
                    onChange={() => updateQuestion(qi, { answer: ci })}
                    aria-label={`${choiceLabel(ci)}を正解にする`}
                    data-testid={`radio-quiz-answer-${block.id}-${qi}-${ci}`}
                  />
                  <span className="w-5 text-sm font-medium">{choiceLabel(ci)}.</span>
                  <Input
                    value={c}
                    onChange={(e) => updateChoice(qi, ci, e.target.value)}
                    data-testid={`input-quiz-choice-${block.id}-${qi}-${ci}`}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={() => removeChoice(qi, ci)}
                    disabled={q.choices.length <= MIN_CHOICES}
                    aria-label="選択肢を削除"
                  >
                    <X className="h-3 w-3" />
                  </Button>
                </div>
              ))}
              {q.choices.length < MAX_CHOICES && (
                <Button variant="ghost" size="sm" className="h-7" onClick={() => addChoice(qi)} data-testid={`button-add-choice-${block.id}-${qi}`}>
                  <Plus className="h-3 w-3 mr-1" />
                  選択肢を追加
                </Button>
              )}
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">解説（全問正解したあとに表示）</Label>
              <Textarea
                value={q.explanation}
                onChange={(e) => updateQuestion(qi, { explanation: e.target.value })}
                className="min-h-[60px]"
                placeholder="例: 動画の2-1で「エクセルやワードのファイルも作れます」と紹介されています。"
                data-testid={`textarea-quiz-explanation-${block.id}-${qi}`}
              />
            </div>
            {questionWarnings(q).length > 0 && (
              <p className="text-xs text-amber-600 flex items-center gap-1">
                <AlertTriangle className="h-3 w-3" />
                {questionWarnings(q).join("／")}
              </p>
            )}
          </div>
        ))}
        <Button
          variant="outline"
          onClick={() => onUpdate({ questions: [...questions, newQuizQuestion()] })}
          data-testid={`button-add-question-${block.id}`}
        >
          <Plus className="h-4 w-4 mr-2" />
          問題を追加
        </Button>
      </CardContent>
    </Card>
  );
}
