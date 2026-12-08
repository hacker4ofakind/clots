import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ClapboardState, ClapboardView } from "@clots/ui-api-schemas";
import { ClapboardPage } from "@/components/clots/clapboard-page";
import { DaemonError, daemonJson } from "@/lib/daemon";

export const dynamic = "force-dynamic";

const urlOf = (clot: string, slug: string) => `/clapboards/${encodeURIComponent(clot)}/${encodeURIComponent(slug)}`;

async function load(params: Promise<{ clot: string; slug: string }>) {
  const p = await params;
  const clot = decodeURIComponent(p.clot);
  const slug = decodeURIComponent(p.slug);
  try {
    const [view, state] = await Promise.all([daemonJson<ClapboardView>(urlOf(clot, slug)), daemonJson<ClapboardState>(`${urlOf(clot, slug)}/state`)]);
    return { clot, slug, view, state };
  } catch (error) {
    if (error instanceof DaemonError && error.status === 404) notFound();
    // The daemon is away: the banner says so, and the page fills when it is back.
    return { clot, slug, view: undefined, state: undefined };
  }
}

export async function generateMetadata({ params }: { params: Promise<{ clot: string; slug: string }> }): Promise<Metadata> {
  const { view, slug } = await load(params);
  return { title: view?.title ?? slug };
}

/** A Clapboard on a page of its own: where a phone opens one, and where a link to it from outside the chat lands. */
export default async function ClapboardRoute({ params }: { params: Promise<{ clot: string; slug: string }> }) {
  const { clot, slug, view, state } = await load(params);
  return <ClapboardPage key={`${clot}/${slug}`} clot={clot} slug={slug} initial={view} initialState={state} />;
}
