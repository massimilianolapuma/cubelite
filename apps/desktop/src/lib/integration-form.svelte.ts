/**
 * Form state shared by the integration preferences (Elasticsearch #501,
 * Prometheus #510): where the endpoint lives and the typed credentials.
 * Secrets are typed here and sent to the keychain; they are never read back.
 */
import type { IntegrationTarget, StoredAuth } from "#lib/tauri.ts";
import { errorMessage } from "./errors.ts";
import { urlProblem, type TargetMode } from "./integration.ts";

export * from "./integration.ts";

/** Where the endpoint lives: off, a service in the cluster, or a URL. */
export class TargetForm {
  mode = $state<TargetMode>("off");
  namespace = $state("");
  service = $state("");
  port = $state(0);
  https = $state(false);
  url = $state("");
  skipTlsVerify = $state(false);

  readonly #defaultPort: number;
  readonly #defaultHttps: boolean;

  constructor(defaultPort: number, defaultHttps: boolean) {
    this.#defaultPort = defaultPort;
    this.#defaultHttps = defaultHttps;
    this.reset();
  }

  /** Back to "off" with defaults: nothing from another context may leak. */
  reset(): void {
    this.mode = "off";
    this.namespace = "";
    this.service = "";
    this.port = this.#defaultPort;
    this.https = this.#defaultHttps;
    this.url = "";
    this.skipTlsVerify = false;
  }

  load(target: IntegrationTarget, skipTlsVerify: boolean): void {
    this.mode = target.kind;
    if (target.kind === "in-cluster") {
      ({ namespace: this.namespace, service: this.service, port: this.port, https: this.https } = target);
    } else {
      this.url = target.url;
    }
    this.skipTlsVerify = skipTlsVerify;
  }

  pick(svc: { namespace: string; name: string; port: number; https: boolean }): void {
    this.namespace = svc.namespace;
    this.service = svc.name;
    this.port = svc.port;
    this.https = svc.https;
  }

  /** The target typed in the form; null when off. */
  target(): IntegrationTarget | null {
    if (this.mode === "off") return null;
    return this.mode === "in-cluster"
      ? {
          kind: "in-cluster",
          namespace: this.namespace.trim(),
          service: this.service.trim(),
          port: this.port,
          https: this.https,
        }
      : { kind: "external", url: this.url.trim() };
  }

  get urlError(): string | null {
    return this.mode === "external" ? urlProblem(this.url) : null;
  }

  get incomplete(): boolean {
    if (this.urlError) return true;
    if (this.mode === "in-cluster") return !this.namespace.trim() || !this.service.trim() || !this.port;
    if (this.mode === "external") return !this.url.trim();
    return false;
  }
}

/** What the credentials fields hold at one moment. */
type Typed = Pick<SecretFields<string>, "method" | "username" | "password" | "secret">;

/**
 * Typed credentials: what the user entered, never what is stored. Nothing is
 * sent to the keychain on account of a method the user did not choose: one
 * that is not known must never be taken for "none", which deletes the secret.
 */
export class SecretFields<M extends string> {
  /** The method shown; "" while the stored one is not known. */
  method = $state<M | "">("none" as M);
  /** The user chose the method since the form was loaded or saved. */
  touched = $state(false);
  username = $state("");
  password = $state("");
  secret = $state("");
  /** Method stored in the keychain for the saved endpoint; null = unknown. */
  stored = $state<M | null>(null);
  /** Whether the keychain is being asked, or its answer was an error. */
  asking = $state(false);
  /** Why the stored credentials are not known, or cannot be used here. */
  problem = $state<string | null>(null);
  /** The keychain has credentials of another endpoint in this one's place. */
  #other = false;
  /** Told apart from the answers to earlier questions. */
  #question = 0;

  /**
   * A save must send "none": the user chose it, or it is shown and what is
   * stored is known to be of another endpoint. Not known is never enough.
   * `moved`: the form is for another endpoint than the saved one, which the
   * answer was about; what is stored can be the new one's.
   */
  removes(moved: boolean): boolean {
    return this.method === "none" && (this.touched || (this.#other && !moved));
  }

  /** "No authentication" is shown, and the keychain was not asked if that is so for this endpoint. */
  unasked(moved: boolean): boolean {
    return this.method === "none" && !this.touched && (this.stored === null || (this.#other && moved));
  }

  /** What is typed now, for {@link saved}. */
  typed(): Typed {
    const { method, username, password, secret } = this;
    return { method, username, password, secret };
  }

  clearSecrets(): void {
    this.password = "";
    this.secret = "";
  }

  reset(): void {
    this.#question++;
    this.method = "none" as M;
    this.touched = false;
    this.#other = false;
    this.username = "";
    this.stored = null;
    this.asking = false;
    this.problem = null;
    this.clearSecrets();
  }

  /** The user's choice: no answer from the keychain replaces it. */
  choose(method: M): void {
    this.method = method;
    this.touched = true;
  }

  /** `sent` is in the keychain: it leaves the form, what was typed since stays. */
  saved(sent: Typed): void {
    if (this.method === sent.method) this.touched = false;
    if (this.username === sent.username) this.username = "";
    if (this.password === sent.password) this.password = "";
    if (this.secret === sent.secret) this.secret = "";
  }

  /** The stored method became known: shown unless the user chose another. */
  setStored(method: M): void {
    this.#question++;
    this.asking = false;
    this.problem = null;
    this.#other = false;
    this.stored = method;
    if (!this.touched) this.method = method;
  }

  /** Asks what is stored for the endpoint in the form. */
  async load(ask: () => Promise<StoredAuth<M>>): Promise<void> {
    const question = ++this.#question;
    this.asking = true;
    this.problem = null;
    this.#other = false;
    try {
      const { method, problem, otherEndpoint } = await ask();
      if (question !== this.#question) return;
      this.setStored(method);
      this.problem = problem;
      this.#other = otherEndpoint;
    } catch (error) {
      if (question !== this.#question) return;
      this.asking = false;
      this.stored = null;
      if (!this.touched) this.method = "";
      this.problem = errorMessage(error);
    }
  }
}
