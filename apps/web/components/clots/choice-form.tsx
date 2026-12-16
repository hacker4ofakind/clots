"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion, type Variants } from "motion/react";
import { CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import type { AskAnswerBody, AskSnapshot } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Questionnaire, QuestionnaireChoice, QuestionnaireChoiceDescription, QuestionnaireChoices, QuestionnaireItem, QuestionnaireTitle } from "@/components/ui/questionnaire";
import { cn } from "@/lib/utils";
import { Timer } from "./timer";

type ChoiceQuestion = NonNullable<AskSnapshot["view"]["questions"]>[number];

/** The choice card's corners are the composer's; what sits in its corner (Ok, and the options to match) is concentric with them, inside the card's padding. */
export const CHOICE_CARD_RADIUS = "rounded-composer";
const INNER_RADIUS = "rounded-[calc(var(--radius-composer)-(--spacing(4)))] md:rounded-[calc(var(--radius-composer)-(--spacing(5)))]";

/** The options taken after a click: a radio question holds the one clicked, a checkbox question adds or drops it. */
export function toggled(question: ChoiceQuestion, current: number[], option: number): number[] {
  if (!question.multiSelect) return [option];
  return current.includes(option) ? current.filter((n) => n !== option) : [...current, option].sort((a, b) => a - b);
}

/** An option's description on a phone: it opens with the option selected and folds when another is, the height moving smoothly. */
function PhoneDescription({ open, text }: { open: boolean; text: string }) {
  const reduce = useReducedMotion();
  return (
    <span className="md:hidden">
      <AnimatePresence initial={false}>
        {open ? (
          <motion.span
            key="description"
            className="block overflow-hidden"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: reduce ? 0 : 0.32, ease: [0.22, 1, 0.36, 1] }}
          >
            <QuestionnaireChoiceDescription className="block pt-0.5 text-body">{text}</QuestionnaireChoiceDescription>
          </motion.span>
        ) : null}
      </AnimatePresence>
    </span>
  );
}

/**
 * A box whose height follows its content smoothly, so moving to a question with more or fewer options eases instead of jumping. It clips
 * the slide, so it reaches out by the rows' own side padding: the rows' hover fill and focus ring are drawn whole, never cut at the text's edge.
 */
function SmoothHeight({ children }: { children: ReactNode }) {
  const reduce = useReducedMotion();
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | "auto">("auto");
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <motion.div className="-mx-3 -my-1 overflow-hidden px-3 py-1" initial={false} animate={{ height }} transition={{ duration: reduce ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}>
      <div ref={inner} className="relative">
        {children}
      </div>
    </motion.div>
  );
}

/**
 * A choice's questions, one at a time, each a column of options with the Clot's picks selected to begin with and labelled. Ok moves on
 * to the next question, and on the last sends every answer. With more than one question, the corner has the count and arrows to move
 * back and forth; moving slides the options the way of travel and fades the question, as the New Clot steps do, while the corner and
 * Ok stay put. The new question comes in as the old one leaves (the leaving one is taken out of the flow), so the card keeps its height,
 * easing only by the difference between the two. On a phone only the selected option shows its description; on a wider screen every one does.
 */
export function ChoiceForm({ snapshot, off, working, send, notes }: { snapshot: AskSnapshot; off: boolean; working: boolean; send: (answer: AskAnswerBody) => void; notes?: ReactNode }) {
  const reduce = useReducedMotion();
  const questions = snapshot.view.questions ?? [];
  const pickLabel = snapshot.view.pickLabel ?? "The Clot's pick";
  const [picks, setPicks] = useState(() => questions.map((q) => q.picks));
  const [[index, direction], setPlace] = useState<[number, number]>([0, 1]);
  const go = (to: number) => setPlace([to, to >= index ? 1 : -1]);
  const last = index === questions.length - 1;
  const several = questions.length > 1;
  const q = questions[index]!;

  const ok = () => {
    if (off) return;
    if (last) send({ action: "pick", picks });
    else go(index + 1);
  };

  const slide: Variants = {
    enter: (d: number) => ({ x: reduce ? 0 : d * 40, opacity: 0 }),
    center: { x: 0, opacity: 1 },
    exit: (d: number) => ({ x: reduce ? 0 : d * -40, opacity: 0 }),
  };

  return (
    <Questionnaire
      item={`q${index}`}
      onItemChange={(item) => go(Number(item.slice(1)))}
      items={questions.map((_, i) => ({ name: `q${i}` }))}
      onSubmit={(e) => {
        e.preventDefault();
        ok();
      }}
      aria-label={snapshot.view.heading}
      data-choice-form
    >
      <div className="flex flex-col gap-2 md:flex-row-reverse md:items-start md:justify-between md:gap-3">
        <div className="flex shrink-0 items-center justify-between gap-2 md:justify-end">
          {snapshot.deadline !== null ? <Timer deadline={snapshot.deadline} prefix="Auto-picks in" /> : null}
          {several ? (
            <div className="flex items-center gap-0.5" data-choice-nav>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous question" disabled={index === 0} onClick={() => go(index - 1)}>
                <CaretLeftIcon />
              </Button>
              <span className="min-w-8 text-center text-caption tabular-nums text-muted-foreground" aria-label={`Question ${index + 1} of ${questions.length}`}>
                {index + 1}/{questions.length}
              </span>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Next question" disabled={last} onClick={() => go(index + 1)}>
                <CaretRightIcon />
              </Button>
            </div>
          ) : null}
        </div>
        {/* The question as seen; the fieldset's legend names it for a screen reader. */}
        <div className="relative min-w-0 md:flex-1">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.p
              key={index}
              aria-hidden
              className="text-dialog-title text-pretty md:text-section"
              initial={reduce ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, y: -6 }}
              transition={{ duration: reduce ? 0 : 0.15 }}
            >
              {q.question}
            </motion.p>
          </AnimatePresence>
        </div>
      </div>
      <SmoothHeight>
        <AnimatePresence mode="popLayout" initial={false} custom={direction}>
          <motion.div key={index} custom={direction} variants={slide} initial="enter" animate="center" exit="exit" transition={{ duration: reduce ? 0 : 0.2 }}>
            {/* Only the current question is drawn; the one leaving keeps showing while it slides out. */}
            <QuestionnaireItem name={`q${index}`} multiple={q.multiSelect} data-question={index} className="gap-1.5 [&[hidden]]:flex">
              <QuestionnaireTitle className="sr-only">{q.question}</QuestionnaireTitle>
              {q.multiSelect ? <p className="text-caption text-muted-foreground">Take any number.</p> : null}
              <QuestionnaireChoices className="-mx-3">
                {q.options.map((option, n) => {
                  const checked = picks[index]!.includes(n);
                  return (
                    <QuestionnaireChoice
                      key={n}
                      value={String(n)}
                      checked={checked}
                      disabled={off}
                      onChange={() => setPicks((all) => all.map((p, j) => (j === index ? toggled(q, p, n) : p)))}
                      className={INNER_RADIUS}
                      data-option={n}
                    >
                      <span className="font-medium">
                        {option.punchline}
                        {q.picks.includes(n) ? <span className="font-normal text-muted-foreground"> ({pickLabel})</span> : null}
                      </span>
                      {option.description !== undefined ? (
                        <>
                          <QuestionnaireChoiceDescription className="max-md:hidden">{option.description}</QuestionnaireChoiceDescription>
                          <PhoneDescription open={checked} text={option.description} />
                        </>
                      ) : null}
                    </QuestionnaireChoice>
                  );
                })}
              </QuestionnaireChoices>
            </QuestionnaireItem>
          </motion.div>
        </AnimatePresence>
      </SmoothHeight>
      {notes}
      <div className="flex md:justify-end">
        <Button type="submit" size="lg" disabled={off} className={cn("h-11 flex-1 md:h-9 md:flex-none", INNER_RADIUS)}>
          {working ? <Spinner /> : null}
          Ok
        </Button>
      </div>
    </Questionnaire>
  );
}
