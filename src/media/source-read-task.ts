import type { Material } from "./material";
import { fetchSourceText } from "./source-fetch";
import { readSource, type SourceAudio, type SourceLink } from "./source-reader";

export type SourceReadState = { link: SourceLink } & (
	| { phase: "running"; detail: string }
	| { phase: "ready"; result: Material | SourceAudio }
	| { phase: "failed" | "cancelled"; detail: string }
);

// Owned by the plugin. Each open view observes the latest read until it closes.
export class SourceReadTask {
	private state?: SourceReadState;
	private controller?: AbortController;
	private listeners = new Set<(state: SourceReadState) => void>();

	get current(): SourceReadState | undefined {
		return this.state;
	}

	get running(): boolean {
		return this.state?.phase === "running";
	}

	subscribe(
		listener: (state: SourceReadState) => void,
		view: AbortSignal,
	): void {
		this.listeners.add(listener);
		view.addEventListener("abort", () => this.listeners.delete(listener), {
			once: true,
		});
	}

	async start(link: SourceLink): Promise<void> {
		if (this.running) return;
		this.controller = new AbortController();
		const { signal } = this.controller;
		const progress = (detail: string) => {
			if (!signal.aborted)
				this.publish({ link, phase: "running", detail });
		};
		progress("Reading source…");
		let state: SourceReadState;
		try {
			const result = await readSource(link, {
				get: (url, headers) => fetchSourceText(url, headers, signal),
				signal,
				progress,
			});
			state = { link, phase: "ready", result };
		} catch (error) {
			state = {
				link,
				phase: "failed",
				detail: error instanceof Error ? error.message : String(error),
			};
		}
		// An explicit cancellation can already have been followed by a retry.
		if (signal.aborted) return;
		this.controller = undefined;
		this.publish(state);
	}

	cancel(): void {
		if (!this.controller || !this.state) return;
		this.controller.abort();
		this.controller = undefined;
		this.publish({
			link: this.state.link,
			phase: "cancelled",
			detail: "Task cancelled.",
		});
	}

	clearResult(): void {
		if (!this.running) this.state = undefined;
	}

	private publish(state: SourceReadState): void {
		this.state = state;
		for (const listener of this.listeners) listener(state);
	}
}
