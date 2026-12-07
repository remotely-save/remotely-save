import { type App, Modal } from "obsidian";

export type SyncSafetyChoice = "cancel" | "quarantine" | "continue";

export class SyncSafetyModal extends Modal {
  private resolveFn: ((choice: SyncSafetyChoice) => void) | undefined;
  private settled = false;

  constructor(
    app: App,
    private readonly message: string,
    private readonly dangerKeys: string[]
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "Sync safety check" });
    contentEl.createEl("p", { text: this.message });

    const listEl = contentEl.createEl("ul");
    const shownKeys = this.dangerKeys.slice(0, 200);
    for (const key of shownKeys) {
      listEl.createEl("li", { text: key });
    }
    if (this.dangerKeys.length > shownKeys.length) {
      listEl.createEl("li", {
        text: `... and ${this.dangerKeys.length - shownKeys.length} more`,
      });
    }

    const buttonContainer = contentEl.createDiv("modal-button-container");
    buttonContainer
      .createEl("button", { text: "Cancel sync" })
      .addEventListener("click", () => this.settle("cancel"));
    buttonContainer
      .createEl("button", {
        text: "Quarantine these files and continue",
      })
      .addEventListener("click", () => this.settle("quarantine"));
    buttonContainer
      .createEl("button", {
        cls: "mod-cta",
        text: "I understand, continue sync",
      })
      .addEventListener("click", () => this.settle("continue"));
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
    if (!this.settled) {
      this.settle("cancel");
    }
  }

  private settle(choice: SyncSafetyChoice) {
    if (this.settled) {
      return;
    }
    this.settled = true;
    const resolveFn = this.resolveFn;
    this.resolveFn = undefined;
    resolveFn?.(choice);
    this.close();
  }

  prompt(): Promise<SyncSafetyChoice> {
    this.open();
    return new Promise((resolve) => {
      this.resolveFn = resolve;
    });
  }
}
