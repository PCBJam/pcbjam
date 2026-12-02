import * as React from "react";
import { Loader2 } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Switch,
} from "@pcbjam/ui";
import type { Tool } from "@pcbjam/shared";
import {
  bindForkOffer,
  closeForkOffer,
  dismissForkHint,
  dropUnloadPrompt,
  endForkOffer,
  leaveForCopy,
  rememberForkedCopy,
  forkOfferState,
  isForkOfferSession,
  noteForkedCopy,
  openForkOffer,
  reportBlocked,
  useForkOffer,
  type ForkCopyRef,
  type ForkOfferPayload,
  type ForkOfferSession,
} from "@/lib/fork-offer";
import { onEditorEvent } from "@/overlay/editor-events";
import {
  appPageUrl,
  billingUrl,
  forkLanding,
  projectPageUrl,
  readCopyFiles,
  requestFork,
  type ForkedCopy,
  type ForkLanding,
  type ForkRefusal,
  type ForkVisibility,
} from "@/lib/fork-project";

/**
 * Fork on edit: the dialog a view-only session offers a copy of the project
 * with. The original is never changed: "Fork and edit" makes a copy in the
 * visitor's own space and loads that copy's editor in place of this page.
 *
 * `ForkOfferHost` binds the backend's offer to the session on screen (the
 * Session menu's "Fork to edit" row opens the dialog through lib/fork-offer)
 * and renders the dialog while it is open. It also hears every action the
 * locked editor blocked: a blocked button, menu item, hotkey or drag opens the
 * dialog, or shows the small hint once the visitor chose to keep viewing.
 *
 * The dialog belongs to the SESSION (`sessionKey`: the person, the project,
 * the working copy), not to the offer's hints. The page fetches its boot
 * payload again on every return to the tab, and a fork that is running at
 * that moment already shows up in it as "your newest copy": such a refresh
 * must not close the dialog under a running fork.
 */
export function ForkOfferHost({
  sessionKey,
  offer,
  scope,
  slug,
  path,
  tool,
}: {
  sessionKey: string;
  offer: ForkOfferPayload;
  scope: string;
  slug: string;
  /** The file the editor was opened on. */
  path?: string;
  tool?: Tool;
}) {
  // The offer is a fresh object on every render of the page; follow its value.
  const hints = JSON.stringify(offer);
  React.useEffect(() => {
    bindForkOffer({ key: sessionKey, offer: JSON.parse(hints) as ForkOfferPayload, source: { scope, slug }, path, tool });
  }, [sessionKey, hints, scope, slug, path, tool]);
  // The session ends with the page, or when the offer is taken back.
  React.useEffect(() => endForkOffer, []);
  // What the locked editor blocked (overlay/editor-events). The rule is in lib/fork-offer.
  React.useEffect(
    () =>
      onEditorEvent((e) => {
        if (e.type === "blocked") reportBlocked(e);
      }),
    [],
  );

  const state = useForkOffer();
  if (!state.session) return null;
  if (!state.open) return state.hint ? <ForkHint /> : null;
  return (
    <ForkOfferDialog
      key={state.session.key}
      session={state.session}
      knownCopy={state.made ?? state.session.offer.copy}
      localChange={state.tainted}
    />
  );
}

const HINT_MS = 4000;

/**
 * The hint a visitor gets for an edit hotkey or a drag after they chose to
 * keep viewing: it says why nothing happened, without the dialog again. A
 * click on it opens the dialog.
 */
function ForkHint() {
  React.useEffect(() => {
    const t = window.setTimeout(dismissForkHint, HINT_MS);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <Button
      type="button"
      variant="plain"
      size="text"
      data-testid="fork-offer-hint"
      onClick={() => openForkOffer()}
      // Colors that the shared theme has (`card`). It has no `popover`: with that
      // name the hint had no background and dark text, unreadable on the board.
      className="fixed bottom-12 left-1/2 z-50 -translate-x-1/2 whitespace-nowrap rounded-full border border-border bg-card px-3 py-1.5 text-xs text-card-foreground shadow-md"
    >
      View only. <span className="font-medium underline underline-offset-4">Fork to edit.</span>
    </Button>
  );
}

type Phase =
  | { at: "ask"; notice?: ForkRefusal }
  /** `visibility`: what was asked for, whatever the hints say meanwhile. */
  | { at: "working"; visibility: ForkVisibility }
  | {
      at: "made";
      copy: ForkedCopy;
      landing: ForkLanding;
      /** The copy filled the storage (the fork route's own answer). */
      storageFull: boolean;
      /** The copy opens view-only for its owner, for that or another plan reason. */
      viewOnly: boolean;
    };

const linkClass = "font-medium text-foreground underline underline-offset-4";

/**
 * A click on a link to the copy that replaces this page (not one that opens a
 * new tab or window, which leaves this page and its run alone): what runs only
 * in this tab ends first, and then the copy is loaded ({@link leaveForCopy}).
 */
const leaveForTheCopy = (e: React.MouseEvent<HTMLAnchorElement>): void => {
  if (!loadsInThisTab(e)) return;
  e.preventDefault();
  // The wait for what ends here can outlast the session the link belongs to.
  const key = forkOfferState().session?.key;
  void leaveForCopy(e.currentTarget.href, undefined, () => !!key && isForkOfferSession(key));
};

/** A plain click: the link replaces this page. Any other click opens a tab or a window. */
function loadsInThisTab(e: React.MouseEvent<HTMLAnchorElement>): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/**
 * A click on a link of the dialog to another page of the app (choose a
 * username, sign in). When it replaces this page, KiCad's unload question
 * goes first ({@link dropUnloadPrompt}); a click that opens a tab leaves this
 * page as it is.
 */
const leaveByLink = (e: React.MouseEvent<HTMLAnchorElement>): void => {
  if (loadsInThisTab(e)) dropUnloadPrompt();
};

/** After this long on the old page, a navigation to the copy is taken for one that did not happen. */
const STILL_HERE_MS = 8000;

function ForkOfferDialog({
  session,
  knownCopy,
  localChange,
}: {
  session: ForkOfferSession;
  knownCopy: ForkCopyRef | undefined;
  /** The safety net fired: this view is no longer the project, so leaving the dialog reloads the page. */
  localChange: boolean;
}) {
  const { key, offer, source, path, tool } = session;
  const [phase, setPhase] = React.useState<Phase>({ at: "ask" });
  const [wantPrivate, setWantPrivate] = React.useState(false);
  // The route refused a private copy, in its own words: the next click makes a
  // public one, and the button says so.
  const [privateRefusal, setPrivateRefusal] = React.useState<string | null>(null);
  // Why a private copy is not possible; null while it is. The hint can arrive
  // or go while the dialog is open (the page fetches its payload again).
  const privateBlocked =
    privateRefusal ?? (offer.privateLimit ? "You have used all the private projects of the Free plan." : null);
  const asksPrivate = wantPrivate && privateBlocked === null;
  // The visitor wanted a private copy and cannot have one, by the route's
  // answer or by a hint that arrived after the choice. A public copy is then
  // never made by the ordinary button: it has to say what it makes.
  const privateRefused = privateRefusal !== null || (wantPrivate && privateBlocked !== null);

  // A fork whose answer arrives after the dialog is gone (the page moved on,
  // or another person signed in) must not load a page or show anything.
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const stillHere = () => alive.current && isForkOfferSession(key);
  const busy = React.useRef(false);

  const working = phase.at === "working";
  const notice = phase.at === "ask" ? phase.notice : undefined;

  const close = () => {
    if (working) return;
    // After a local change the view on screen is not the project any more: the
    // only way back to it is a reload. Read from the store, not from the prop:
    // the change can arrive while the dialog is already open.
    if (forkOfferState().tainted) {
      dropUnloadPrompt();
      window.location.reload();
      return;
    }
    if (phase.at === "made") {
      // The copy exists: the next time the dialog opens, it knows about it.
      noteForkedCopy(key, phase.copy);
      return;
    }
    closeForkOffer();
  };

  const fork = async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const visibility: ForkVisibility = asksPrivate ? "private" : "public";
      setPhase({ at: "working", visibility });
      const answer = await requestFork(source, visibility);
      if (!stillHere()) return;
      if (!answer.ok) {
        const { refusal } = answer;
        if (refusal.kind === "private-limit" || refusal.kind === "people-limit") {
          setWantPrivate(false);
          setPrivateRefusal(refusal.message);
        }
        setPhase({ at: "ask", notice: refusal });
        return;
      }
      const listing = await readCopyFiles(answer.copy);
      if (!stillHere()) return;
      const landing = forkLanding(answer.copy, listing?.files ?? null, path, answer.skipped, tool);
      // Two sources for "it opens view-only": the fork's own measurement, and
      // what the copy's listing says about it.
      const storageFull = answer.storageFull || listing?.readOnly === "storage";
      const viewOnly = storageFull || listing?.readOnly === "plan";
      if (landing.missing.length === 0 && !landing.unread && !viewOnly) {
        // Nothing to tell: load the copy (its editor, or its page when no file
        // was open). The loader stays up until the page is replaced. A live
        // simulation of this tab ends first: the copy opens with nothing running.
        // The copy exists whatever becomes of the navigation, so it is known
        // from here on.
        rememberForkedCopy(key, answer.copy);
        await leaveForCopy(landing.editorUrl ?? landing.pageUrl, undefined, stillHere);
        // A navigation that does not happen (the browser asked "Leave site?" and
        // the visitor stayed, or the address did not load) must not leave a
        // loader that never ends and a dialog that cannot be closed.
        window.setTimeout(() => {
          if (stillHere()) setPhase({ at: "made", copy: answer.copy, landing, storageFull, viewOnly });
        }, STILL_HERE_MS);
        return;
      }
      setPhase({ at: "made", copy: answer.copy, landing, storageFull, viewOnly });
    } finally {
      busy.current = false;
    }
  };

  const storageFull = offer.storageFull || notice?.kind === "storage-full";
  const ended = notice?.kind === "signed-out" || notice?.kind === "gone" || notice?.kind === "too-large";
  const cannotFork = storageFull || offer.needsUsername || ended;
  const retry = notice?.kind === "no-answer" || notice?.kind === "error" || notice?.kind === "name-taken";
  const forkLabel = retry
    ? "Try again"
    : privateRefused
      ? "Fork as a public copy"
      : knownCopy
        ? "Make another copy"
        : "Fork and edit";

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        data-testid="fork-offer-dialog"
        data-phase={phase.at}
        data-known-copy={knownCopy ? `${knownCopy.scope}/${knownCopy.slug}` : ""}
        data-local-change={localChange ? "yes" : "no"}
        // The wx port takes every key from the window unless a text field has
        // the focus, and this dialog's focus is on a button: without this, keys
        // typed here would also zoom, pan and select on the board behind it.
        onKeyDown={(e) => e.stopPropagation()}
        onKeyUp={(e) => e.stopPropagation()}
        onKeyPress={(e) => e.stopPropagation()}
        // While the copy is made the dialog stays: no Escape, no click outside, no close button.
        className={working ? "[&>button:last-child]:hidden" : undefined}
        // Escape is closed by hand. The wx port cancels every Escape at the
        // window before a dialog sees it (its guard against the browser's own
        // Escape), and a cancelled Escape is one this dialog would ignore.
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          close(); // does nothing while the copy is made
        }}
        onPointerDownOutside={(e) => working && e.preventDefault()}
        onInteractOutside={(e) => working && e.preventDefault()}
      >
        {phase.at === "made" ? (
          <Made phase={phase} wanted={path} />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Fork this project to edit it</DialogTitle>
              <DialogDescription>
                You are viewing {source.scope}/{source.slug}. Your changes go to your own copy.{" "}
                {(phase.at === "working" ? phase.visibility === "private" : asksPrivate)
                  ? "The copy is private: only you can open it."
                  : "The copy is public: anyone can view it."}
              </DialogDescription>
            </DialogHeader>

            {working ? (
              <div className="flex items-center gap-2 py-2 text-sm" data-testid="fork-offer-working" role="status">
                <Loader2 className="animate-spin" size={16} />
                <span>Making your copy...</span>
              </div>
            ) : (
              <>
                {knownCopy && (
                  <p className="text-sm" data-testid="fork-offer-existing">
                    You already have a copy:{" "}
                    <span className="font-mono">
                      {knownCopy.scope}/{knownCopy.slug}
                    </span>
                  </p>
                )}
                {localChange && (
                  <p className="rounded-md border border-border bg-muted/50 p-3 text-sm" data-testid="fork-offer-local-change">
                    Something in this view was changed, and a view-only session cannot save it. Fork the project to
                    edit your own copy. Keep viewing reloads the page and shows the project as it is.
                  </p>
                )}
                <Notice notice={notice} offer={offer} source={source} storageFull={storageFull} />
                {!cannotFork && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Switch
                      id="fork-offer-private"
                      data-testid="fork-offer-private"
                      checked={asksPrivate}
                      disabled={privateBlocked !== null}
                      onCheckedChange={setWantPrivate}
                    />
                    <Label htmlFor="fork-offer-private" className={privateBlocked !== null ? "text-muted-foreground" : undefined}>
                      Make my copy private
                    </Label>
                    {privateBlocked !== null && notice?.kind !== "private-limit" && notice?.kind !== "people-limit" && (
                      <p className="w-full text-xs text-muted-foreground" data-testid="fork-offer-private-reason">
                        {privateBlocked}{" "}
                        <a className={linkClass} href={billingUrl()} target="_blank" rel="noopener noreferrer">
                          See Pro
                        </a>
                      </p>
                    )}
                  </div>
                )}
              </>
            )}

            {!working && (
              <DialogFooter>
                <Button variant="outline" onClick={close} data-testid="fork-offer-keep-viewing">
                  Keep viewing
                </Button>
                {!cannotFork && (
                  <Button
                    variant={knownCopy && !retry && !privateRefused ? "outline" : "default"}
                    onClick={() => void fork()}
                    data-testid="fork-offer-confirm"
                  >
                    {forkLabel}
                  </Button>
                )}
                {knownCopy && (
                  <Button asChild variant={cannotFork || retry || privateRefused ? "outline" : "default"}>
                    <a href={projectPageUrl(knownCopy.scope, knownCopy.slug)} data-testid="fork-offer-open-copy" onClick={leaveForTheCopy}>
                      Open my copy
                    </a>
                  </Button>
                )}
              </DialogFooter>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** What stands in the way of a fork: known before the click (the offer's hints) or answered by the route. */
function Notice({
  notice,
  offer,
  source,
  storageFull,
}: {
  notice: ForkRefusal | undefined;
  offer: ForkOfferPayload;
  source: { scope: string; slug: string };
  storageFull: boolean;
}) {
  const box = (kind: string, children: React.ReactNode) => (
    <p className="rounded-md border border-border bg-muted/50 p-3 text-sm" data-testid="fork-offer-notice" data-kind={kind}>
      {children}
    </p>
  );
  const plan = (text: string) => (
    <a className={linkClass} href={billingUrl()} target="_blank" rel="noopener noreferrer">
      {text}
    </a>
  );
  const username = (
    <a className={linkClass} href={appPageUrl("/welcome", source)} data-testid="fork-offer-choose-username" onClick={leaveByLink}>
      Choose a username
    </a>
  );

  if (notice?.kind === "signed-out") {
    return box(
      "signed-out",
      <>
        You are signed out.{" "}
        <a className={linkClass} href={appPageUrl("/login", source)} onClick={leaveByLink}>
          Sign in
        </a>{" "}
        to fork this project.
      </>,
    );
  }
  if (notice?.kind === "gone") {
    return box(
      "gone",
      notice.workingCopy
        ? "The working copy you are viewing no longer exists, so it cannot be forked. Reload the page to see the project as it is now."
        : "This project is no longer public, so it cannot be forked.",
    );
  }
  if (notice?.kind === "too-large") {
    return box("too-large", `This project is too large to fork (${notice.message}). The limit is 500 files or 100 MB.`);
  }
  if (offer.needsUsername) {
    return box("needs-username", <>Your copy is published under your username, and you have not chosen one yet. {username}</>);
  }
  if (storageFull) {
    return box(
      "storage-full",
      <>
        {notice?.kind === "storage-full"
          ? notice.message
          : "Your storage is full, so a copy cannot be made. Delete files or projects to get under the limit, or upgrade to Pro."}{" "}
        {plan("Plan and storage")}
      </>,
    );
  }
  if (notice?.kind === "private-limit") {
    return box(
      "private-limit",
      <>
        {notice.message} Your copy can still be made as a public one. {plan("See Pro")}
      </>,
    );
  }
  if (notice?.kind === "people-limit") {
    return box("people-limit", <>{notice.message} Your copy can still be made as a public one.</>);
  }
  if (notice?.kind === "forbidden") return box("forbidden", notice.message);
  if (notice?.kind === "name-taken") return box("name-taken", "A project with that name was just created. Try again.");
  if (notice?.kind === "no-answer") {
    return box(
      "no-answer",
      "No answer from the server. Check your connection and try again. If the first try did get through, you will have two copies and can delete one.",
    );
  }
  if (notice?.kind === "error") return box("error", notice.message);
  return null;
}

/** The copy exists, and there is something to say before it opens. */
function Made({ phase, wanted }: { phase: Extract<Phase, { at: "made" }>; wanted?: string }) {
  const { copy, landing, storageFull, viewOnly } = phase;
  const wantedMissing = !!wanted && landing.missing.includes(wanted);
  return (
    <>
      <DialogHeader>
        <DialogTitle>Your copy is ready</DialogTitle>
        <DialogDescription>
          {copy.scope}/{copy.slug} is your own copy. {copy.visibility === "private" ? "Only you can open it." : "Anyone can view it."}
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-3 text-sm" data-testid="fork-offer-made">
        {viewOnly && (
          <p data-testid="fork-offer-made-storage">
            {storageFull
              ? "The copy filled your storage, so it opens view-only until you free some space."
              : "The copy opens view-only: your account is over a limit of its plan."}{" "}
            <a className={linkClass} href={billingUrl()} target="_blank" rel="noopener noreferrer">
              Plan and storage
            </a>
          </p>
        )}
        {landing.missing.length > 0 && (
          <div>
            <p>
              {wantedMissing
                ? "The file you had open is not in the copy, so the copy opens on its project page. Missing:"
                : "These files could not be copied:"}
            </p>
            <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5 font-mono text-xs" data-testid="fork-offer-missing">
              {landing.missing.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}
        {landing.unread && <p>The copy's file list could not be read, so it opens on its project page.</p>}
      </div>
      <DialogFooter>
        {landing.editorUrl && landing.missing.length > 0 && (
          <Button asChild variant="outline">
            <a href={landing.pageUrl} data-testid="fork-offer-made-page" onClick={leaveForTheCopy}>
              Project page
            </a>
          </Button>
        )}
        <Button asChild>
          <a href={landing.editorUrl ?? landing.pageUrl} data-testid="fork-offer-made-open" onClick={leaveForTheCopy}>
            {landing.editorUrl ? "Open the editor" : "Open my copy"}
          </a>
        </Button>
      </DialogFooter>
    </>
  );
}
