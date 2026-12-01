import { afterEach, describe, expect, it } from "vitest";
import {
  bindForkOffer,
  closeForkOffer,
  endForkOffer,
  forkOfferApplies,
  forkOfferState,
  forkSessionKey,
  isForkOfferSession,
  noteForkedCopy,
  openForkOffer,
  readForkOffer,
} from "./fork-offer";

const OFFER = { storageFull: false, privateLimit: false, needsUsername: false };

afterEach(() => endForkOffer());

describe("readForkOffer", () => {
  it("is null without the field (an older or another backend)", () => {
    expect(readForkOffer(undefined)).toBeNull();
    expect(readForkOffer(null)).toBeNull();
    expect(readForkOffer("yes")).toBeNull();
  });

  it("reads the hints and the newest copy", () => {
    expect(readForkOffer({})).toEqual(OFFER);
    expect(
      readForkOffer({
        storageFull: true,
        privateLimit: true,
        needsUsername: true,
        copy: { scope: "bob", slug: "blinky", name: "Blinky" },
      }),
    ).toEqual({
      storageFull: true,
      privateLimit: true,
      needsUsername: true,
      copy: { scope: "bob", slug: "blinky", name: "Blinky" },
    });
    // Only `true` is a hint; a copy without an address is none.
    expect(readForkOffer({ storageFull: "no", copy: { scope: "bob" } })).toEqual(OFFER);
  });
});

describe("forkOfferApplies", () => {
  const base = { offer: OFFER, readOnly: true, pinnedView: false, mobile: false, tool: "pcbnew" as const };

  it("shows the offer in a view-only PCB or schematic session", () => {
    expect(forkOfferApplies(base)).toBe(true);
    expect(forkOfferApplies({ ...base, tool: "eeschema" })).toBe(true);
  });

  it("leaves everything else as it is", () => {
    expect(forkOfferApplies({ ...base, offer: null })).toBe(false);
    expect(forkOfferApplies({ ...base, readOnly: false })).toBe(false);
    expect(forkOfferApplies({ ...base, pinnedView: true })).toBe(false);
    expect(forkOfferApplies({ ...base, mobile: true })).toBe(false);
    expect(forkOfferApplies({ ...base, tool: "gerbview" })).toBe(false);
  });
});

describe("forkSessionKey", () => {
  const boot = { me: { user: { id: "u-alice" } }, project: { id: "p-1" }, copy: { id: "c-main" } };

  it("names the person, the project and the working copy", () => {
    expect(forkSessionKey(boot)).toBe("u-alice:p-1:c-main");
    expect(forkSessionKey({ ...boot, copy: undefined })).toBe("u-alice:p-1:");
    // Another person on the same page is another session.
    expect(forkSessionKey({ ...boot, me: { user: { id: "u-bob" } } })).not.toBe(forkSessionKey(boot));
  });

  it("is null without a signed-in person or a project", () => {
    expect(forkSessionKey(null)).toBeNull();
    expect(forkSessionKey({ ...boot, me: { user: null } })).toBeNull();
    expect(forkSessionKey({ ...boot, me: "alice" })).toBeNull();
    expect(forkSessionKey({ ...boot, project: {} })).toBeNull();
  });
});

describe("the offer of the session", () => {
  const SOURCE = { scope: "alice", slug: "blinky" };
  const ALICE = { key: "u-alice:p-1:", offer: OFFER, source: SOURCE, path: "blinky.kicad_sch", tool: "eeschema" as const };
  const COPY = { scope: "alice", slug: "blinky-2", name: "Blinky" };

  it("opens only when there is one, and ends with the session", () => {
    expect(openForkOffer()).toBe(false);
    expect(forkOfferState().open).toBe(false);

    bindForkOffer(ALICE);
    expect(forkOfferState().open).toBe(false);
    expect(openForkOffer()).toBe(true);
    expect(forkOfferState()).toMatchObject({ open: true, session: { path: "blinky.kicad_sch", tool: "eeschema" } });

    closeForkOffer();
    expect(forkOfferState().open).toBe(false);

    openForkOffer();
    endForkOffer();
    expect(forkOfferState()).toEqual({ session: null, open: false });
    expect(isForkOfferSession(ALICE.key)).toBe(false);
  });

  it("stays open when the same session only gets fresher hints", () => {
    bindForkOffer(ALICE);
    openForkOffer();
    // The page fetched its payload again while a fork was running: the fork
    // already shows up as the newest copy, and a limit was reached.
    bindForkOffer({ ...ALICE, offer: { ...OFFER, privateLimit: true, copy: COPY } });
    expect(forkOfferState()).toMatchObject({ open: true, session: { offer: { privateLimit: true, copy: COPY } } });
    expect(isForkOfferSession(ALICE.key)).toBe(true);
  });

  it("remembers a copy the session made until the backend names one itself", () => {
    bindForkOffer(ALICE);
    openForkOffer();
    noteForkedCopy(ALICE.key, { ...COPY, visibility: "public" } as typeof COPY);
    expect(forkOfferState()).toMatchObject({ open: false, made: COPY });
    // Hints that do not know the copy yet (their lookup was cut short) do not forget it.
    bindForkOffer({ ...ALICE, offer: OFFER });
    expect(forkOfferState().made).toEqual(COPY);
    // The backend's own answer is the newer knowledge: a copy made in another
    // tab since then is the one to open, not the one remembered here.
    const newer = { ...COPY, slug: "blinky-3" };
    bindForkOffer({ ...ALICE, offer: { ...OFFER, copy: newer } });
    expect(forkOfferState().made).toBeUndefined();
    expect(forkOfferState().session?.offer.copy).toEqual(newer);
  });

  it("keeps nothing for another person, even with the same hints", () => {
    bindForkOffer(ALICE);
    openForkOffer();
    noteForkedCopy(ALICE.key, COPY);
    openForkOffer();

    // Bob signed in in another tab; this page fetched its payload again.
    const BOB = { ...ALICE, key: "u-bob:p-1:" };
    bindForkOffer(BOB);
    expect(forkOfferState()).toEqual({ session: BOB, open: false });
    // An answer for Alice's fork that arrives now belongs to nobody.
    expect(isForkOfferSession(ALICE.key)).toBe(false);
    noteForkedCopy(ALICE.key, COPY);
    expect(forkOfferState().made).toBeUndefined();
  });
});
