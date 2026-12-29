import { CheckCircleIcon, ClockIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { ProjectCard, PublicationView } from "@clots/ui-api-schemas";
import { describeFile } from "@/lib/project-file";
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

/**
 * What a change to a repository does, apart from why it is proposed: where it goes, what happens in each case, and every file it
 * publishes, exactly. The files are the only part anyone else will read, so they are set apart under a heading of their own.
 */
export function ProjectChange({ project }: { project: ProjectCard }) {
  const cancels = project.inverse === "cancel";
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
        </dd>
        {project.conditions.length > 0 ? (
          <>
            <dt className="text-muted-foreground">How</dt>
            <dd className="min-w-0">
              <ul className="flex flex-col gap-1" data-project-conditions>
                {project.conditions.map((line, i) => (
                  <li key={i} className="break-words">
                    <InlineCode text={line} />
                  </li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
      </dl>
      <section className="flex flex-col gap-3" aria-label={cancels ? "Files that would not be published" : "What is published"} data-project-files>
        <div>
          <h3 className="text-body font-semibold">{cancels ? "What would not be published" : "What is published"}</h3>
          <p className="text-label font-normal leading-normal text-muted-foreground">{cancels ? "The change you approved, as it waits now." : "These files, exactly as shown. The reasons above stay in this chat."}</p>
        </div>
        {project.withheld ? <p className="text-body">The files are not shown: they hold what looks like a password, token or key now.</p> : null}
        <ul className="flex flex-col gap-3">
          {project.files.map((file) => {
            const { label, other, facts, before, after, code } = describeFile(file);
            return (
              <li key={file.path} className="flex min-w-0 flex-col gap-1" data-project-file={file.path}>
                <p className="text-body break-words">
                  <span className="font-medium">{label}: </span>
                  <code className="font-mono text-code break-all">{file.path}</code>
                  {other ? (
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
                {before === after ? null : <DiffBlock before={before} after={after} prose={!code} focusable label={`${label} ${file.path}`} />}
              </li>
            );
          })}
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

/** Where an approved change stands, under the line its card folded into. It follows the change, and says a step aloud when it comes. */
export function PublicationStatus({ publication }: { publication: PublicationView }) {
  const ToneIcon = TONES[publication.tone] ?? ClockIcon;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-6 text-label leading-normal font-normal text-muted-foreground" data-publication={publication.phase} data-publication-revision={`${publication.proposal}:${publication.revision}`}>
      <span role="status" className="inline-flex min-w-0 items-center gap-1.5">
        <ToneIcon size={16} aria-hidden className={publication.tone === "attention" ? "shrink-0 text-primary-ink" : "shrink-0"} />
        <span className="min-w-0 break-words">
          <InlineCode text={publication.label} />
        </span>
      </span>
      {publication.pull ? (
        <span className="inline-flex items-center max-md:min-h-11">
          <PullLink pull={publication.pull} />
        </span>
      ) : null}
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
