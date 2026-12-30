import { CheckCircleIcon, ClockIcon, InfoIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { ProjectCard, PublicationView } from "@clots/ui-api-schemas";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { describeFiles } from "@/lib/project-file";
import { cn } from "@/lib/utils";
import { DiffBlock } from "./diff-block";
import { InlineCode } from "./inline-code";

const LINK = "rounded-sm font-medium text-primary-ink underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A pull request the daemon checked. Its address is made by the daemon, never taken from what GitHub or a file said. */
function PullLink({ pull, children }: { pull: { number: number; url: string }; children?: React.ReactNode }) {
  return (
    <a href={pull.url} target="_blank" rel="noopener noreferrer" className={LINK} data-pull={pull.number}>
      {children ?? `Pull request #${pull.number}`}
    </a>
  );
}

/** What happens in each case. */
function Conditions({ lines, className }: { lines: string[]; className?: string }) {
  return (
    <ul className={cn("flex flex-col gap-1", className)} data-project-conditions>
      {lines.map((line, i) => (
        <li key={i} className="break-words">
          <InlineCode text={line} />
        </li>
      ))}
    </ul>
  );
}

/** The same behind a button, for who has seen it work. It opens by click, tap and keyboard, so it is no hover tooltip. */
function HowButton({ lines }: { lines: string[] }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        {/* The negative margins keep the line's height while the touch target is full size. */}
        <button type="button" aria-label="How it is published" className="ml-1 inline-flex size-6 items-center justify-center rounded-sm align-middle text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:-my-3 max-md:size-11">
          <InfoIcon size={16} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent collisionPadding={12} className="text-label leading-normal">
        <Conditions lines={lines} />
      </PopoverContent>
    </Popover>
  );
}

/**
 * What a change to a repository does, apart from why it is proposed: where it goes, what happens in each case, and every file it
 * publishes, exactly.
 */
export function ProjectChange({ project }: { project: ProjectCard }) {
  const cancels = project.inverse === "cancel";
  const how = project.conditions.length > 0;
  return (
    <>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-label font-normal leading-normal md:text-body md:leading-normal" data-project-route>
        <dt className="text-muted-foreground">Project</dt>
        <dd className="min-w-0 break-words">
          <code className="font-mono text-code break-all">{project.repository}</code>
        </dd>
        <dt className="text-muted-foreground">Goes to</dt>
        <dd className="min-w-0 break-words">
          {project.pull ? (
            <>
              <PullLink pull={project.pull}>
                #{project.pull.number} {project.pull.title}
              </PullLink>
              <span className="block text-muted-foreground">
                <InlineCode text={project.pull.reason} />
              </span>
            </>
          ) : (
            <code className="font-mono text-code break-all">{project.target}</code>
          )}
        </dd>
        <dt className="text-muted-foreground">When</dt>
        <dd className="min-w-0 break-words" data-project-timing>
          <InlineCode text={project.timing} />
          {how && project.familiar ? <HowButton lines={project.conditions} /> : null}
        </dd>
        {how && !project.familiar ? (
          <>
            <dt className="text-muted-foreground">How</dt>
            <dd className="min-w-0">
              <Conditions lines={project.conditions} />
            </dd>
          </>
        ) : null}
      </dl>
      <section className="flex flex-col gap-3" aria-label={cancels ? "Files that would not be published" : "What is published"} data-project-files>
        {cancels ? <h3 className="text-body font-semibold">What would not be published</h3> : null}
        {project.withheld ? <p className="text-body">The files are not shown: they hold what looks like a password, token or key now.</p> : null}
        <ul className="flex flex-col gap-3">
          {describeFiles(project.files).map(({ path, label, other, facts, before, after, code }) => (
            <li key={path} className="flex min-w-0 flex-col gap-1" data-project-file={path}>
              <p className="text-body break-words">
                <span className="font-medium">{label}: </span>
                {label === "Moved" && other ? (
                  <>
                    <code className="font-mono text-code break-all">{other.path}</code> to <code className="font-mono text-code break-all">{path}</code>
                  </>
                ) : (
                  <code className="font-mono text-code break-all">{path}</code>
                )}
                {label !== "Moved" && other ? (
                  <span className="block text-muted-foreground">
                    {other.label} <code className="font-mono text-code break-all">{other.path}</code>
                  </span>
                ) : null}
              </p>
              {facts.length > 0 ? (
                <ul className="text-label font-normal leading-normal text-muted-foreground" data-project-facts>
                  {facts.map((fact) => (
                    <li key={fact}>{fact}</li>
                  ))}
                </ul>
              ) : null}
              {before === after ? null : <DiffBlock before={before} after={after} prose={!code} focusable label={`${label} ${path}`} />}
            </li>
          ))}
        </ul>
        {cancels ? null : (
          <p className="text-label font-normal leading-normal text-muted-foreground" data-project-audience>
            {[project.audience, ...project.notes].map((line) => (
              <span key={line} className="block">
                <InlineCode text={line} />
              </span>
            ))}
          </p>
        )}
      </section>
    </>
  );
}

const TONES = { waiting: ClockIcon, done: CheckCircleIcon, attention: WarningCircleIcon } as const;

/** What a message or a folded card carries about a published change, when it does. */
export const publicationOf = (data: Record<string, unknown> | null | undefined): PublicationView | undefined => {
  const p = data?.publication as PublicationView | undefined;
  return p && typeof p.label === "string" && typeof p.phase === "string" ? p : undefined;
};

/** The label with its pull request as the link: the words that name it, or its number after them. */
function Linked({ label, pull }: { label: string; pull?: PublicationView["pull"] }) {
  if (!pull) return <InlineCode text={label} />;
  const link = (words: string) => (
    <a href={pull.url} target="_blank" rel="noopener noreferrer" aria-label={`Pull request #${pull.number}`} className={cn(LINK, "max-md:py-3")} data-pull={pull.number}>
      {words}
    </a>
  );
  const named = new RegExp(`(pull request #${pull.number}(?!\\d))`, "i");
  const [head, words, tail] = label.split(named);
  return words === undefined ? (
    <>
      <InlineCode text={label} /> ({link(`#${pull.number}`)})
    </>
  ) : (
    <>
      <InlineCode text={head ?? ""} />
      {link(words)}
      <InlineCode text={tail ?? ""} />
    </>
  );
}

/**
 * The one line an approved change's card folds into: its name and where it stands. It follows the change, and says a step aloud
 * when it comes.
 */
export function PublicationStatus({ publication, ref }: { publication: PublicationView; ref?: React.Ref<HTMLParagraphElement> }) {
  const ToneIcon = TONES[publication.tone] ?? ClockIcon;
  return (
    <p ref={ref} tabIndex={-1} className="flex items-start gap-2 rounded-sm text-label leading-normal font-normal text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring" data-ask-outcome data-publication={publication.phase} data-publication-revision={`${publication.proposal}:${publication.revision}`}>
      <ToneIcon size={16} aria-hidden className={cn("mt-0.5 shrink-0", publication.tone === "attention" && "text-primary-ink")} />
      <span className="min-w-0 break-words">
        “{publication.title}” ·{" "}
        <span role="status">
          <Linked label={publication.label} pull={publication.pull} />
        </span>
      </span>
    </p>
  );
}

/** The link of a message about a change, below its words. */
export function PublicationLink({ publication }: { publication: PublicationView }) {
  if (!publication.pull) return null;
  return (
    <span className="inline-flex items-center max-md:min-h-11">
      <PullLink pull={publication.pull} />
    </span>
  );
}
