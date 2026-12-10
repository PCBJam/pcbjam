import { Button } from "@pcbjam/ui";
import { LANDING_URL, PRODUCT_URL } from "@/lib/config";

/**
 * The demo's way into the hosted product. The demo runs the editor with no
 * account and no server, so a project lives in one browser; the card says what
 * an account adds and links there. Shown only by a build that names the
 * product (PRODUCT_URL, set by scripts/deploy/build-demo.mjs).
 */
export function OpenProductCard() {
  if (!PRODUCT_URL) return null;
  return (
    <section className="mb-10 rounded-lg border bg-card p-5" data-testid="open-product-card">
      <h2 className="mb-1 text-lg font-medium">Keep your projects online</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        This demo needs no account, and what you open here stays in this browser. With a free PCBJam
        account your projects are saved online, and you can share them and work on them together in
        real time.
      </p>
      <Button asChild>
        <a href={PRODUCT_URL} data-testid="open-product-link">
          Open PCBJam
        </a>
      </Button>
      <p className="mt-3 text-xs text-muted-foreground">
        <a href={`${LANDING_URL}/privacy`} target="_blank" rel="noreferrer" className="underline underline-offset-4">
          Privacy policy
        </a>
      </p>
    </section>
  );
}
