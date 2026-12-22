import { EnebularClient } from "../enebular/client";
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

  private readonly resetListeners = new Set<() => void>();
  /** Called after a logout or a project switch: background work for the old session must stop at once. */
  onReset(fn: () => void): () => void {
    this.resetListeners.add(fn);
    return () => this.resetListeners.delete(fn);
  }
  private reset(): void {
    for (const fn of [...this.resetListeners]) { try { fn(); } catch { /* ignore */ } }
  }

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
    await c.authenticate(); // verified POST /auth/login; throws on bad credentials
    this.save({ ...this.config(), email, password });
    this.cached = c;
  }

  logout(): void {
    const { email: _e, password: _p, projectId: _pid, openFlowId: _f, openFlowTitle: _t, openFlowProjectId: _fp, openFlowProjectTitle: _ft, ...rest } = this.config();
    this.save(rest);
    this.cached = undefined;
    this.reset();
  }

  client(): EnebularClient {
    const { email, password } = this.config();
    if (!email || !password) throw new Error("not logged in to enebular");
    if (!this.cached || this.cached.cfg.email !== email || this.cached.cfg.password !== password) this.cached = this.make(email, password);
    return this.cached;
  }

  /**
   * Selects another project. The open flow stays open (it is in the editor, and saving it goes to its own project);
   * a flow opened before 0.1.2 has no project recorded, so the project it was opened in is recorded first.
   */
  setProject(pid: string): void {
    const cur = this.config();
    if (cur.projectId === pid) return;
    const keep = cur.openFlowId && !cur.openFlowProjectId && cur.projectId ? { openFlowProjectId: cur.projectId } : {};
    this.save({ ...cur, ...keep, projectId: pid });
    this.reset();
  }
  setOpenFlow(fid: string, title: string, pid?: string, projectTitle?: string): void {
    const { openFlowProjectTitle: _ft, ...cur } = this.config();
    this.save({
      ...cur,
      openFlowId: fid,
      openFlowTitle: title,
      openFlowProjectId: pid ?? cur.projectId,
      ...(projectTitle ? { openFlowProjectTitle: projectTitle } : {}),
    });
  }
  clearOpenFlow(): void {
    const { openFlowId: _f, openFlowTitle: _t, openFlowProjectId: _fp, openFlowProjectTitle: _ft, ...rest } = this.config();
    this.save(rest);
  }
  /** The project of `fid`: the open flow's own project for the open flow, else the selected project. */
  projectOf(fid: string): string | undefined {
    const c = this.config();
    return c.openFlowId === fid ? (c.openFlowProjectId ?? c.projectId) : c.projectId;
  }
}
