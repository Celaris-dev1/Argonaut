  activate(id: string): void {
    const t = this.tabs.find((x) => x.id === id);
    if (!t) return;
    if (this.active !== id) {
      this.active = id;
      this.invalidate();
      this.onActivate?.(id);
    }
    // Viewing a tab acknowledges its background activity.
    if (t.dirty) {
      t.dirty = false;
      this.invalidate();
    }
  }
