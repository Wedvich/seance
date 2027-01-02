/** A question or `wake` note held for the end of a running turn, as the daemon rendered it. */
export interface Waiting {
  readonly id: string;
  readonly push: string;
  /** The full text, when `push` is a stub. */
  readonly body?: string;
}

declare module "claude-code" {
  interface PluginState {
    inbox: { waiting: Waiting[] };
  }
}
