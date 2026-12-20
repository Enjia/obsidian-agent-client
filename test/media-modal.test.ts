// @vitest-environment jsdom
import { App } from "obsidian";
import { expect, it, vi } from "vitest";
import { transcribeWithBailian } from "../src/media/bailian-transcription";
import { MediaModal } from "../src/media/MediaModal";
import { MediaStore } from "../src/media/media-store";
import { SourceReadTask } from "../src/media/source-read-task";
import { fetchSourceText } from "../src/media/source-fetch";
import { transcribeSource } from "../src/media/transcription";
import { TranscriptionTask } from "../src/media/transcription-task";

vi.mock("../src/media/source-fetch", () => ({ fetchSourceText: vi.fn() }));

vi.mock("../src/media/bailian-transcription", () => ({
	transcribeWithBailian: vi.fn(),
}));

vi.mock("../src/media/transcription", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/media/transcription")>()),
	transcribeSource: vi.fn(),
}));

vi.mock("obsidian", () => {
	function createElement(
		this: HTMLElement,
		tag: string,
		options?: {
			text?: string;
			cls?: string;
			attr?: Record<string, string>;
		},
	): HTMLElement {
		const element = Object.assign(document.createElement(tag), {
			createEl: createElement,
			setText(this: HTMLElement, value: string) {
				this.textContent = value;
			},
		});
		element.textContent = options?.text ?? "";
		if (options?.cls) element.className = options.cls;
		for (const [name, value] of Object.entries(options?.attr ?? {})) {
			element.setAttribute(name, value);
		}
		return this.appendChild(element);
	}
	class TFolder {}
	return {
		TFolder,
		Notice: class {},
		normalizePath: (value: string) => value,
		App: class {
			vault = {
				folders: new Map<string, TFolder>(),
				getAbstractFileByPath: (path: string) =>
					this.vault.folders.get(path) ?? null,
				createFolder: vi.fn(async (path: string) => {
					this.vault.folders.set(path, new TFolder());
				}),
				create: vi.fn(async (_path: string, _content: string) => {}),
			};
			secretStorage = {
				getSecret: (id: string) =>
					id === "bailian-test" ? "test-key" : null,
			};
		},
		SecretComponent: class {
			setValue() {
				return this;
			}
			onChange() {
				return this;
			}
		},
		Modal: class {
			constructor(readonly app: App) {}
			contentEl = Object.assign(document.createElement("div"), {
				createEl: createElement,
				createDiv(
					this: HTMLElement & { createEl: typeof createElement },
					options: Parameters<typeof createElement>[1],
				) {
					return this.createEl("div", options);
				},
				empty: () => this.contentEl.replaceChildren(),
			});
			setTitle() {}
			open() {
				(this as unknown as MediaModal).onOpen();
			}
			close() {
				(this as unknown as MediaModal).onClose();
			}
		},
		Setting: class {
			constructor(private parent: HTMLElement) {}
			setName() {
				return this;
			}
			setDesc() {
				return this;
			}
			addComponent(callback: (el: HTMLElement) => unknown) {
				callback(this.parent);
				return this;
			}
			addText(
				callback: (component: {
					inputEl: HTMLInputElement;
					setPlaceholder(value: string): unknown;
					setValue(value: string): unknown;
				}) => void,
			) {
				const inputEl = this.parent.appendChild(
					document.createElement("input"),
				);
				callback({
					inputEl,
					setPlaceholder(this: object, value) {
						inputEl.placeholder = value;
						return this;
					},
					setValue(this: object, value) {
						inputEl.value = value;
						return this;
					},
				});
				return this;
			}
			addButton(
				callback: (component: {
					buttonEl: HTMLButtonElement;
					setButtonText(value: string): unknown;
					onClick(handler: () => void): unknown;
					setCta(): unknown;
				}) => void,
			) {
				const button = this.parent.appendChild(
					document.createElement("button"),
				);
				callback({
					buttonEl: button,
					setButtonText(this: object, value) {
						button.textContent = value;
						return this;
					},
					onClick(this: object, handler) {
						button.addEventListener("click", handler);
						return this;
					},
					setCta(this: object) {
						return this;
					},
				});
				return this;
			}
			addDropdown(
				callback: (component: {
					addOption(): unknown;
					setValue(): unknown;
					onChange(): unknown;
				}) => void,
			) {
				callback({
					addOption(this: object) {
						return this;
					},
					setValue(this: object) {
						return this;
					},
					onChange(this: object) {
						return this;
					},
				});
				return this;
			}
		},
	};
});

it("waits for confirmation, keeps processing after closing, and reopens the latest progress", async () => {
	const store = new MediaStore(
		{
			exists: async () => false,
			read: async () => "",
			write: async () => {},
		},
		"media.json",
	);
	const task = new TranscriptionTask();
	const modal = new MediaModal(
		new App(),
		{ agents: () => [], defaultAgentId: () => "", start: vi.fn() },
		store,
		task,
		new SourceReadTask(),
		{ ffmpeg: "ffmpeg", whisper: "whisper", model: "model.bin" },
	);
	const audio = {
		title: "Episode One",
		url: "https://example.org/episode",
		audioUrl: "https://example.org/audio.mp3",
	};
	const back = vi.fn();
	const transcribe = vi.mocked(transcribeSource).mockReset();
	const button = (name: string) => {
		const element = Array.from(
			modal.contentEl.querySelectorAll("button"),
		).find((node) => node.textContent === name);
		if (!element) throw new Error("Missing button " + name);
		return element;
	};
	const confirm = async () => {
		await vi.waitFor(() =>
			expect(button("开始本地转录").hidden).toBe(false),
		);
		button("开始本地转录").click();
	};
	modal.openSource(audio, back);
	await vi.waitFor(() => expect(button("开始本地转录").hidden).toBe(false));
	expect(transcribe).not.toHaveBeenCalled();
	expect(button("云端转录（百炼）").hidden).toBe(false);
	expect(modal.contentEl.querySelector('[role="status"]')?.textContent).toBe(
		"Episode One",
	);
	button("云端转录（百炼）").click();
	expect(
		modal.contentEl.querySelector('[role="status"]')?.textContent,
	).toContain("普通百炼 API Key");
	expect(task.current).toBeUndefined();
	button("← 返回订阅").click();
	expect(back).toHaveBeenCalledOnce();
	expect(transcribe).not.toHaveBeenCalled();

	let reportProgress: ((status: string) => void) | undefined;
	let taskSignal: AbortSignal | undefined;
	let finish: (() => void) | undefined;
	transcribe.mockImplementationOnce((_audio, { signal, progress }) => {
		taskSignal = signal;
		reportProgress = progress;
		return new Promise((resolve) => {
			finish = () =>
				resolve({
					title: audio.title,
					method: "local-transcription",
					text: "First transcript",
				});
		});
	});
	modal.openSource(audio, back);
	await confirm();
	expect(transcribe).toHaveBeenCalledOnce();
	expect(taskSignal?.aborted).toBe(false);

	button("← 返回订阅").click();
	expect(taskSignal?.aborted).toBe(false);
	expect(back).toHaveBeenCalledTimes(2);
	reportProgress?.("Transcribing locally…");
	const rejected = task.start(
		{
			kind: "source",
			audio: {
				title: "Second",
				source: "https://example.org/second",
				audioUrl: "https://example.org/second.mp3",
			},
		},
		{ ffmpeg: "ffmpeg", whisper: "whisper", model: "model.bin" },
	);
	expect(rejected).toBe(false);

	modal.openSource(undefined, back);
	expect(
		modal.contentEl.querySelector('[role="status"]')?.textContent,
	).toContain("Episode One · Transcribing locally…");
	expect(button("开始本地转录").hidden).toBe(true);
	modal.close();
	finish?.();
	await vi.waitFor(() => expect(task.current?.phase).toBe("ready"));
	modal.openSource();
	expect(modal.contentEl.querySelector("textarea")?.value).toContain(
		"First transcript",
	);
	modal.close();

	transcribe.mockImplementationOnce((_audio, { signal }) => {
		taskSignal = signal;
		return new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () =>
				reject(new Error("Cancelled")),
			);
		});
	});
	modal.openSource(
		{
			...audio,
			title: "Episode Two",
			url: "https://example.org/second",
		},
		back,
	);
	expect(modal.contentEl.querySelector("textarea")?.value).toBe("");
	await confirm();
	expect(taskSignal?.aborted).toBe(false);
	button("Cancel task").click();
	expect(taskSignal?.aborted).toBe(true);
	await vi.waitFor(() =>
		expect(
			modal.contentEl.querySelector('[role="status"]')?.textContent,
		).toContain("Episode Two · 已取消转录。"),
	);
	modal.close();
});

it("starts the cloud task with the selected Obsidian secret only after clicking the button", async () => {
	const cloud = vi
		.mocked(transcribeWithBailian)
		.mockReset()
		.mockResolvedValue({
			title: "Public episode",
			method: "bailian-transcription",
			text: "云端逐字稿",
		});
	const store = new MediaStore(
		{
			exists: async () => true,
			read: async () =>
				JSON.stringify({
					version: 1,
					subscriptions: [],
					bailianSecretId: "bailian-test",
				}),
			write: async () => {},
		},
		"media.json",
	);
	const app = new App();
	const createNote = vi.spyOn(app.vault, "create");
	const createFolder = vi.spyOn(app.vault, "createFolder");
	const start = vi.fn();
	const modal = new MediaModal(
		app,
		{
			agents: () => [{ id: "agent", displayName: "Agent" }],
			defaultAgentId: () => "agent",
			start,
		},
		store,
		new TranscriptionTask(),
		new SourceReadTask(),
		{ ffmpeg: "ffmpeg", whisper: "whisper", model: "model.bin" },
	);
	try {
		modal.openSource({
			url: "https://example.com/episode",
			title: "Public episode",
			audioUrl: "https://example.com/audio.mp3",
		});
		const button = Array.from(
			modal.contentEl.querySelectorAll("button"),
		).find((node) => node.textContent === "云端转录（百炼）");
		await vi.waitFor(() => expect(button?.hidden).toBe(false));
		expect(cloud).not.toHaveBeenCalled();
		button?.click();
		await vi.waitFor(() =>
			expect(modal.contentEl.querySelector("textarea")?.value).toContain(
				"云端逐字稿",
			),
		);
		expect(cloud).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				audioUrl: "https://example.com/audio.mp3",
			}),
			"test-key",
			expect.any(AbortSignal),
			expect.any(Function),
		);
		const action = (name: string) =>
			Array.from(modal.contentEl.querySelectorAll("button")).find(
				(node) => node.textContent === name,
			);
		action("Save as note")?.click();
		await vi.waitFor(() =>
			expect(createNote).toHaveBeenCalledWith(
				"Resources/转录内容/Media - Public episode.md",
				expect.stringContaining("云端逐字稿"),
			),
		);
		expect(createFolder).toHaveBeenCalledWith("Resources/转录内容");
		action("Summarize with agent")?.click();
		await vi.waitFor(() =>
			expect(start).toHaveBeenCalledWith(
				"agent",
				expect.stringContaining(
					"Resources/转录内容/Summary - Public episode.md",
				),
			),
		);
	} finally {
		modal.close();
	}
});

function readingWindow() {
	const store = new MediaStore(
		{
			exists: async () => false,
			read: async () => "",
			write: async () => {},
		},
		"media.json",
	);
	const task = new TranscriptionTask();
	const modal = new MediaModal(
		new App(),
		{ agents: () => [], defaultAgentId: () => "", start: vi.fn() },
		store,
		task,
		new SourceReadTask(),
		{ ffmpeg: "ffmpeg", whisper: "whisper", model: "model.bin" },
	);
	const button = (name: string) => {
		const el = Array.from(modal.contentEl.querySelectorAll("button")).find(
			(node) => node.textContent === name,
		);
		if (!el) throw new Error("Missing button " + name);
		return el;
	};
	const input = () =>
		modal.contentEl.querySelector<HTMLInputElement>(
			'input[placeholder="Source URL"]',
		)!;
	const preview = () => modal.contentEl.querySelector("textarea")!.value;
	const status = () =>
		modal.contentEl.querySelector('[role="status"]')!.textContent;
	const read = (url: string) => {
		input().value = url;
		input().dispatchEvent(new Event("input"));
		button("Read source").click();
	};
	const fetch = vi.mocked(fetchSourceText).mockReset();
	let finish!: (html: string) => void;
	fetch.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	return {
		modal,
		task,
		button,
		input,
		preview,
		status,
		read,
		fetch,
		finish: (html: string) => finish(html),
	};
}

it("reopens a manual read in progress and restores the article completed while hidden", async () => {
	const { modal, button, input, preview, status, read, fetch, finish } =
		readingWindow();
	const url = "https://example.org/article";
	modal.openSource();
	read(url);
	const signal = fetch.mock.calls[0][2]!;
	const previousPreview = modal.contentEl.querySelector("textarea")!;
	modal.close();
	expect(signal.aborted).toBe(false);
	modal.openSource();
	expect(input().value).toBe(url);
	expect(input().disabled).toBe(true);
	expect(status()).toContain("后台");
	const bar = modal.contentEl.querySelector("progress")!;
	expect(bar.max).toBe(3);
	expect(bar.value).toBe(1);
	expect(bar.getAttribute("aria-valuetext")).toContain("获取网页");
	expect(modal.contentEl.textContent).toContain("第 2 / 3 步");
	button("Read source").click();
	expect(fetch).toHaveBeenCalledOnce();
	modal.close();
	finish(
		"<article><p>The entire article was read in the background.</p></article>",
	);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(previousPreview.value).toBe("");
	modal.openSource();
	expect(input().value).toBe(url);
	expect(input().disabled).toBe(false);
	expect(preview()).toContain("The entire article");
	const complete = modal.contentEl.querySelector("progress")!;
	expect(complete.value).toBe(complete.max);
	expect(modal.contentEl.textContent).toContain("读取完成");
	expect(fetch).toHaveBeenCalledOnce();
	modal.close();
});

it("lets Cancel task stop a reopened read and ignores a late response after retry", async () => {
	const { modal, button, input, preview, status, read, fetch, finish } =
		readingWindow();
	const url = "https://example.org/slow";
	modal.openSource();
	read(url);
	modal.close();
	modal.openSource();
	expect(fetch.mock.calls[0][2]?.aborted).toBe(false);
	button("Cancel task").click();
	expect(fetch.mock.calls[0][2]?.aborted).toBe(true);
	await vi.waitFor(() => expect(status()).toContain("cancelled"));
	expect(input().disabled).toBe(false);
	fetch.mockResolvedValueOnce("<p>New result after the retry</p>");
	button("Read source").click();
	await vi.waitFor(() => expect(preview()).toContain("New result"));
	finish("<p>Stale article</p>");
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(preview()).toContain("New result");
	expect(fetch).toHaveBeenCalledTimes(2);
	modal.close();
});

it("reattaches to a subscription read and keeps the audio action pending while closed", async () => {
	const { modal, task, button, input, status, fetch, finish } =
		readingWindow();
	const link = { url: "https://example.org/episode" };
	modal.openSource(link, vi.fn());
	button("← 返回订阅").click();
	modal.openSource(link, vi.fn());
	expect(fetch).toHaveBeenCalledOnce();
	modal.close();
	finish(
		'<title>Podcast episode</title><meta property="og:audio" content="/episode.mp3">',
	);
	await new Promise((resolve) => setTimeout(resolve, 0));
	modal.openSource();
	expect(input().value).toBe(link.url);
	expect(status()).toBe("Podcast episode");
	expect(task.current).toBeUndefined();
	expect(button("开始本地转录").hidden).toBe(false);
	expect(button("云端转录（百炼）").hidden).toBe(false);
	modal.close();
});

it("keeps the dedicated transcript view separate from a newer background read", async () => {
	const { modal, task, read, input, preview, finish, fetch, button } =
		readingWindow();
	const audio = {
		source: "https://example.org/audio",
		title: "Episode",
		audioUrl: "https://example.org/audio.mp3",
	};
	vi.mocked(transcribeSource).mockResolvedValueOnce({
		title: audio.title,
		method: "local-transcription",
		text: "Earlier transcript",
	});
	task.start(
		{ kind: "source", audio },
		{ ffmpeg: "ffmpeg", whisper: "whisper", model: "model.bin" },
	);
	await vi.waitFor(() => expect(task.current?.phase).toBe("ready"));
	modal.openSource();
	read("https://example.org/new");
	modal.close();
	modal.openTranscription(vi.fn());
	expect(preview()).toContain("Earlier transcript");
	expect(input().value).toBe(audio.source);
	expect(input().disabled).toBe(true);
	expect(button("Read source").disabled).toBe(true);
	button("Cancel task").click();
	expect(fetch.mock.calls[0][2]?.aborted).toBe(false);
	finish("<p>Newly loaded article</p>");
	await vi.waitFor(() => expect(input().disabled).toBe(false));
	expect(preview()).toContain("Earlier transcript");
	modal.close();
	modal.openSource();
	expect(input().value).toBe("https://example.org/new");
	expect(preview()).toContain("Newly loaded article");
	expect(fetch).toHaveBeenCalledOnce();
	modal.close();
});

it("keeps the elapsed time across reopen and stops updating after cancel", () => {
	vi.useFakeTimers();
	const { modal, read, button } = readingWindow();
	try {
		modal.openSource();
		read("https://example.org/slow");
		vi.advanceTimersByTime(2000);
		expect(modal.contentEl.textContent).toContain("已用 2 秒");
		modal.close();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(3000);
		modal.openSource();
		expect(modal.contentEl.textContent).toContain("已用 5 秒");
		button("Cancel task").click();
		expect(vi.getTimerCount()).toBe(0);
		expect(
			modal.contentEl.querySelector("progress")!.closest("[hidden]"),
		).not.toBeNull();
	} finally {
		modal.close();
		vi.useRealTimers();
	}
});

it("restores the failed stage and clears it when the link changes", async () => {
	const { modal, input, read, status, fetch } = readingWindow();
	fetch.mockReset().mockRejectedValueOnce(new Error("HTTP 429"));
	modal.openSource();
	read("https://example.org/error");
	await vi.waitFor(() => expect(status()).toContain("HTTP 429"));
	modal.close();
	modal.openSource();
	expect(modal.contentEl.textContent).toContain("获取网页失败");
	expect(status()).toContain("HTTP 429");
	input().value = "https://example.org/other";
	input().dispatchEvent(new Event("input"));
	expect(
		modal.contentEl
			.querySelector(".agent-client-read-progress")
			?.hasAttribute("hidden"),
	).toBe(true);
	modal.close();
});
