import { EnebularClient } from "../enebular/client";
import { listProjects } from "../enebular/api";
import type { LocalStore } from "../store/files";
import type { AppConfig } from "../store/vault";

const BASE_URL = "https://enebular.com/api/v1";
const FILE = "config.json";

export class Session {
  private cached: EnebularClient | undefined;
  constructor(
    private readonly store: LocalStore,
    private readonly fetchImpl?: typeof fetch,
    private readonly baseUrl: string = BASE_URL,
  ) {}

  config(): AppConfig {
    return this.store.readJson<AppConfig>(FILE) ?? {};
  }
  private save(c: AppConfig): void {
    this.store.writeJson(FILE, c);
  }
  private make(email: string, password: string): EnebularClient {
    return new EnebularClient({ baseUrl: this.baseUrl, email, password }, this.fetchImpl);
  }

  /** Verifies the credentials against enebular, then persists them. */
  async login(email: string, password: string): Promise<void> {
    const c = this.make(email, password);
    await listProjects(c); // forces an actual login; throws on bad credentials
    this.save({ ...this.config(), email, password });
    this.cached = c;
  }

  logout(): void {
    const { email: _e, password: _p, projectId: _pid, openFlowId: _f, openFlowTitle: _t, ...rest } = this.config();
    this.save(rest);
    this.cached = undefined;
  }

  client(): EnebularClient {
    const { email, password } = this.config();
    if (!email || !password) throw new Error("not logged in to enebular");
    if (!this.cached || this.cached.cfg.email !== email || this.cached.cfg.password !== password) this.cached = this.make(email, password);
    return this.cached;
  }

  setProject(pid: string): void {
    this.save({ ...this.config(), projectId: pid });
  }
  setOpenFlow(fid: string, title: string): void {
    this.save({ ...this.config(), openFlowId: fid, openFlowTitle: title });
  }
}
