import { Notice, Platform, Plugin } from "obsidian";
import { ContextEngine } from "./core/context/ContextEngine";
import { createLogger } from "./core/logger";
import type { ClaudeWorkspaceApi, WorkspaceModule } from "./core/module-api";
import { ModuleRegistry } from "./core/ModuleRegistry";
import { loadedPlugin, loadedPlugins } from "./core/plugins";
import { mergeData, WorkspaceSettingTab, type CoreSettingsSection, type PluginData } from "./core/settings";
import type { DesktopServices } from "./desktop";
import { builtinModules } from "./modules";
import { CliBridge } from "./modules/cli";
import { ShippedModules } from "./modules/shipped";

/** How often to look for plugins turned on, off or updated, and for new CLI commands (Obsidian has no event). */
const PLUGIN_WATCH_MS = 2000;

export default class ClaudeWorkspacePlugin extends Plugin {
  data!: PluginData;
  registry!: ModuleRegistry;
  engine!: ContextEngine;
  /** Server, installer and chat view. Null on mobile. */
  desktop: DesktopServices | null = null;
  coreSettingsSections: CoreSettingsSection[] = [];
  /** Public API for other plugins: `app.plugins.plugins["claude-workspace"].api`. */
  api!: ClaudeWorkspaceApi;
  /** Modules for the commands plugins register with Obsidian's CLI. Desktop only, like that CLI. */
  cliBridge: CliBridge | null = null;
  /** The modules that ship with this plugin; the custom ones (for another plugin) can be deleted and restored. */
  shippedModules!: ShippedModules;
  private pluginsSeen = "";
  private settingTab: WorkspaceSettingTab | null = null;
  /** Set by onunload: startup work still under way must not register anything after it. */
  private unloaded = false;
  readonly log = createLogger("core", () => this.data?.debug ?? false);

  /**
   * Awaits nothing. Obsidian shows "Plugin … is taking long to load" when onload takes more than 3 s, and while it
   * starts, each await here waits behind the other plugins' startup work (sync, network, their own loading). So the
   * settings are read after onload returns, and the desktop part (Agent SDK, local server, chat) once the workspace is
   * ready, when no plugin is loading.
   */
  override onload(): void {
    void this.start().catch((e: unknown) => {
      this.log.error("failed to start", e);
      new Notice(`Claude Workspace: failed to start (${e instanceof Error ? e.message : String(e)}). See the developer console.`, 15000);
    });
  }

  private async start(): Promise<void> {
    const saved: unknown = await this.loadData();
    if (this.unloaded) return;
    this.data = mergeData(saved);

    this.registry = new ModuleRegistry({
      app: this.app,
      plugin: this,
      platform: Platform.isDesktopApp ? "desktop" : "mobile",
      isDebug: () => this.data.debug,
      isModuleEnabled: (id) => this.data.modules[id]?.enabled,
      setModuleEnabled: async (id, enabled) => {
        this.data.modules[id] = { ...this.data.modules[id], enabled };
        await this.persist();
      },
      loadModuleData: (id) => this.data.modules[id]?.data,
      saveModuleData: async (id, data) => {
        this.data.modules[id] = { ...this.data.modules[id], data };
        await this.persist();
      },
      getActiveContext: () => this.engine.collect(),
      getActiveView: () => this.engine.currentLeaf()?.view ?? null,
      notifyContextChanged: () => this.engine.notifyChanged(),
      getPlugin: (id) => loadedPlugin(this.app, id),
    });
    this.engine = new ContextEngine(this.app, this.registry, createLogger("context", () => this.data.debug));
    this.engine.attach(this);

    this.api = {
      version: 1,
      registerModule: (mod: WorkspaceModule) => this.registry.add(mod, { kind: "plugin" }),
    };

    this.shippedModules = new ShippedModules(this.registry, builtinModules, {
      deleted: () => this.data.deletedModules,
      setDeleted: async (ids) => {
        this.data.deletedModules = ids;
        await this.persist();
      },
      forget: async (id) => {
        delete this.data.modules[id];
        await this.persist();
      },
    });
    this.shippedModules.add();
    if (Platform.isDesktopApp) this.cliBridge = new CliBridge(this.app, this.registry);

    this.settingTab = new WorkspaceSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // Modules may depend on other plugins (Excalidraw), which load in any order.
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      if (Platform.isDesktopApp) void this.startDesktop();
      void this.registry.start().then(() => {
        this.log.debug("modules started");
        this.watchPlugins();
        // Chromium slows timers to about one a minute while the window is hidden: catch up when it shows again.
        this.registerInterval(window.setInterval(() => this.watchPlugins(), PLUGIN_WATCH_MS));
        this.registerDomEvent(document, "visibilitychange", () => {
          if (!document.hidden) this.watchPlugins();
        });
      });
    });
  }

  /** Node-only code lives behind a dynamic import so the bundle still loads on mobile. */
  private async startDesktop(): Promise<void> {
    try {
      const { startDesktop } = await import("./desktop");
      if (this.unloaded) return;
      const desktop = await startDesktop(this);
      if (this.unloaded) return void desktop.dispose();
      this.desktop = desktop;
      // Obsidian draws the definitions of the last update(): add the connection, instructions and voice sections.
      this.settingTab?.update();
    } catch (e) {
      this.log.error("desktop features failed to start", e);
      new Notice(`Claude Workspace: failed to start (${e instanceof Error ? e.message : String(e)}). See the developer console.`, 15000);
    }
  }

  override onunload(): void {
    this.unloaded = true;
    void this.desktop?.dispose();
    this.cliBridge?.dispose();
    // Not there yet if Obsidian unloads us before the settings were read.
    void (this.registry as ModuleRegistry | undefined)?.stop();
  }

  /** A plugin turned on, off or updated changes which modules can load and which CLI commands exist. */
  private watchPlugins(): void {
    const seen = loadedPlugins(this.app)
      .map((p) => `${p.id}@${p.version}`)
      .join(",");
    if (seen !== this.pluginsSeen) {
      this.pluginsSeen = seen;
      void this.registry.refreshAvailability();
    }
    this.cliBridge?.sync();
  }

  /**
   * Deletes a custom module: it is left out until restored (its code ships here), and its settings and the skills
   * it installed go.
   */
  async deleteModule(id: string): Promise<void> {
    if (this.registry.list().find((m) => m.id === id)?.origin.kind !== "custom") return;
    const skills = this.registry.contentsOf(id).skills;
    await this.shippedModules.delete(id);
    await this.desktop?.trashModuleSkills(skills);
  }

  async persist(): Promise<void> {
    await this.saveData(this.data);
  }
}
