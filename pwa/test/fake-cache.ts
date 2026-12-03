/** The worker's scope: Cache Storage resolves a relative key against it. */
export const ORIGIN = "https://pwa.test";

/**
 * Cache Storage is a browser boundary Bun does not provide. Bodies are kept as blobs, and
 * keys come back absolute, as the real `keys()` returns them.
 */
export class FakeCache {
  readonly bodies = new Map<string, Blob>();
  refusePut: (url: string) => boolean = () => false;

  async put(request: string, response: Response): Promise<void> {
    const url = new URL(request, ORIGIN).href;
    if (this.refusePut(url)) throw new Error("QuotaExceededError");
    this.bodies.set(url, await response.blob());
  }

  async match(request: string): Promise<Response | undefined> {
    const body = this.bodies.get(new URL(request, ORIGIN).href);
    return body === undefined ? undefined : new Response(body);
  }

  async keys(): Promise<readonly { readonly url: string }[]> {
    return [...this.bodies.keys()].map((url) => ({ url }));
  }

  async delete(request: string): Promise<boolean> {
    return this.bodies.delete(new URL(request, ORIGIN).href);
  }

  paths(): readonly string[] {
    return [...this.bodies.keys()].map((url) => new URL(url).pathname).toSorted();
  }
}

export class FakeStorage {
  readonly opened: string[] = [];
  readonly cache = new FakeCache();
  failOpen = false;
  /** Every call to `open`, failed ones too. */
  attempts = 0;

  async open(name: string): Promise<FakeCache> {
    this.attempts += 1;
    if (this.failOpen) throw new Error("SecurityError");
    this.opened.push(name);
    return this.cache;
  }
}
