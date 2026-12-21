/**
 * Per-component task queue: client events, server-initiated renders and join
 * syncs of one component run one at a time, in order, and never interleave.
 * Used by LiveTSServer and by @magnusbag/livets-testing so tests see the same
 * ordering as a live server.
 */
export class ComponentTaskQueue {
  // componentId -> tail of its queue
  private readonly tails: Map<string, Promise<void>> = new Map();

  /**
   * Appends `task` to the queue of `componentId`. The returned promise settles
   * when the task has run and never rejects: errors are passed to `onError`
   * (default: logged with `label`).
   */
  enqueue(
    componentId: string,
    label: string,
    task: () => Promise<void>,
    onError: (error: unknown) => void = error =>
      console.error(`Error processing ${label} for component ${componentId}:`, error)
  ): Promise<void> {
    const previous = this.tails.get(componentId) ?? Promise.resolve();
    const tail = previous.then(task).catch(onError);
    this.tails.set(componentId, tail);
    void tail.then(() => {
      if (this.tails.get(componentId) === tail) {
        this.tails.delete(componentId);
      }
    });
    return tail;
  }

  /** Resolves once every task queued so far for `componentId` has run. */
  idle(componentId: string): Promise<void> {
    return this.tails.get(componentId) ?? Promise.resolve();
  }

  /** True while `componentId` has queued or running tasks. */
  isBusy(componentId: string): boolean {
    return this.tails.has(componentId);
  }

  /** Tails of every non-empty queue (e.g. to wait for in-flight work). */
  pending(): Promise<void>[] {
    return [...this.tails.values()];
  }

  /** Forgets the queue of `componentId` (tasks already queued still run). */
  delete(componentId: string): void {
    this.tails.delete(componentId);
  }

  clear(): void {
    this.tails.clear();
  }
}
