import type { MediaStore } from "./media-store";
import { mountReadProgress } from "./read-progress";
import { SourceReadTask, type SourceReadState } from "./source-read-task";
import {
	Modal,
	normalizePath,
	Notice,
	SecretComponent,
	Setting,
	type App,
	TFolder,
} from "obsidian";
import { extname } from "path";
import {
	INLINE_SUMMARY_LIMIT,
	materialMarkdown,
	summaryPrompt,
	type Material,
} from "./material";
import type { SourceAudio, SourceLink } from "./source-reader";
import {
	defaultTranscriptionTools,
	type TranscriptionTools,
} from "./transcription";
import {
	type TranscriptionTask,
	type TranscriptionInput,
	type TranscriptionState,
} from "./transcription-task";

const MEDIA_OUTPUT_FOLDER = "Resources/转录内容";

interface SummaryChat {
	agents(): Array<{ id: string; displayName: string }>;
	defaultAgentId(): string;
	start(agentId: string, prompt: string): Promise<void>;
}

export class MediaModal extends Modal {
	private view?: AbortController;
	private pendingSource?: {
		link?: SourceLink;
		back?: () => void;
		transcription?: boolean;
	};
	private unsubscribeTask?: () => void;
	private followingTask = false;
	private recorder?: MediaRecorder;
	private stream?: MediaStream;
	private microphoneRequest = false;
	private discardRecording = false;
	private closed = false;
	private material?: Material;
	private pendingTranscription?: SourceAudio;
	private sourceInput!: HTMLInputElement;
	private readButton!: HTMLButtonElement;
	private showReadProgress!: ReturnType<typeof mountReadProgress>;
	private transcribeButton!: HTMLButtonElement;
	private cloudButton!: HTMLButtonElement;
	private cloudSecretId = "";
	private preview!: HTMLTextAreaElement;
	private status!: HTMLElement;
	private summarizing = false;
	private agentId?: string;

	constructor(
		app: App,
		private chat: SummaryChat,
		private store: MediaStore,
		private transcription: TranscriptionTask,
		private reading: SourceReadTask,
		private tools: TranscriptionTools = defaultTranscriptionTools(),
	) {
		super(app);
	}

	openSource(link?: SourceLink, back?: () => void): void {
		this.pendingSource = { link, back };
		this.open();
	}

	openTranscription(back: () => void): void {
		this.pendingSource = { back, transcription: true };
		this.open();
	}

	onOpen(): void {
		this.closed = false;
		const view = new AbortController();
		this.view = view;
		this.setTitle("Read, transcribe and summarize");
		const pending = this.pendingSource;
		this.pendingSource = undefined;
		const source = pending?.link;
		const back = pending?.back;
		const task = this.transcription.current;
		const read = this.reading.current;
		const restoreRead =
			read &&
			!pending?.transcription &&
			(!source ||
				this.reading.running ||
				(read.phase === "ready" &&
					source.url === read.link.url &&
					source.transcriptUrl === read.link.transcriptUrl &&
					source.audioUrl === read.link.audioUrl));
		if (source && this.reading.running && source.url !== read?.link.url) {
			new Notice("已有链接正在读取。请等待完成或取消后再打开其他链接。");
		}
		const link = restoreRead ? read.link : source;
		this.followingTask = Boolean(
			!restoreRead && task && (!source || source.url === task.source),
		);
		this.pendingTranscription = undefined;
		this.material = undefined;
		if (back) {
			this.contentEl
				.createEl("button", {
					text: "← 返回订阅",
					attr: { type: "button" },
				})
				.addEventListener("click", () => {
					this.close();
					back();
				});
		}
		const readLink = () => {
			const url = this.sourceInput.value.trim();
			this.readLink(link?.url === url ? link : { url });
		};
		new Setting(this.contentEl)
			.setName("Article, podcast or video link")
			.addText((text) => {
				this.sourceInput = text
					.setPlaceholder("Source URL")
					.setValue(
						link?.url ??
							(this.followingTask ? (task?.source ?? "") : ""),
					).inputEl;
				this.sourceInput.addEventListener("input", () => {
					this.followingTask = false;
					this.clearSourceResult();
					this.report("");
				});
				this.sourceInput.addEventListener("keydown", (event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						readLink();
					}
				});
			})
			.addButton((button) => {
				this.readButton = button.buttonEl;
				button.setButtonText("Read source").onClick(readLink);
			});
		new Setting(this.contentEl)
			.setName("Whisper model")
			.setDesc("Path to a multilingual whisper.cpp model file.")
			.addText((text) => {
				const input = text.setValue(this.tools.model).inputEl;
				void this.store
					.read()
					.then(({ model }) => {
						if (
							!model ||
							view.signal.aborted ||
							input.value !== this.tools.model
						)
							return;
						this.tools.model = model;
						input.value = model;
					})
					.catch((error: unknown) => {
						if (!view.signal.aborted) {
							this.report(
								error instanceof Error
									? error.message
									: String(error),
							);
						}
					});
				input.addEventListener("change", () => {
					this.tools.model =
						input.value.trim() || defaultTranscriptionTools().model;
					input.value = this.tools.model;
					void this.store
						.setModel(this.tools.model)
						.catch((error: unknown) =>
							this.report(
								error instanceof Error
									? error.message
									: String(error),
							),
						);
				});
			});
		new Setting(this.contentEl)
			.setName("百炼 API Key")
			.setDesc("云端转录使用北京地域的普通百炼 API Key。")
			.addComponent((el) => {
				const picker = new SecretComponent(this.app, el);
				this.cloudSecretId = "";
				let selectionChanged = false;
				void this.store
					.read()
					.then(({ bailianSecretId }) => {
						if (view.signal.aborted || selectionChanged) return;
						this.cloudSecretId = bailianSecretId ?? "";
						picker.setValue(this.cloudSecretId);
					})
					.catch(() => {
						if (!view.signal.aborted)
							this.report("无法读取百炼 API Key 配置。");
					});
				return picker.onChange(async (id) => {
					selectionChanged = true;
					this.cloudSecretId = id;
					try {
						await this.store.setBailianSecretId(id);
					} catch {
						if (!view.signal.aborted)
							this.report("无法保存百炼 API Key 配置。");
					}
				});
			});
		const controls = this.contentEl.createDiv({
			cls: "agent-client-media-controls",
		});
		const file = controls.createEl("input", {
			attr: {
				type: "file",
				accept: "audio/*,video/*",
				"aria-label": "Audio file",
			},
		});
		file.addEventListener("change", () => {
			const input = file.files?.[0];
			file.value = "";
			if (input) {
				this.startTranscription({
					kind: "file",
					file: input,
					title: input.name,
					extension: extname(input.name),
				});
			}
		});
		const record = controls.createEl("button", { text: "Record" });
		record.addEventListener("click", () => void this.record(record));
		controls
			.createEl("button", { text: "Cancel task" })
			.addEventListener("click", () => {
				if (this.followingTask) this.transcription.cancel();
				else this.reading.cancel();
				if (this.recorder || this.microphoneRequest) {
					this.discardRecording = true;
					if (this.recorder?.state === "recording")
						this.recorder.stop();
					this.report("Recording cancelled.");
				}
			});
		this.showReadProgress = mountReadProgress(this.contentEl, view.signal);
		this.status = this.contentEl.createDiv({ attr: { role: "status" } });
		this.transcribeButton = this.contentEl.createEl("button", {
			text: "开始本地转录",
			attr: { type: "button" },
		});
		this.transcribeButton.hidden = true;
		this.transcribeButton.addEventListener("click", () => {
			const audio = this.pendingTranscription;
			if (!audio) return;
			this.startTranscription({ kind: "source", audio });
		});
		this.cloudButton = this.contentEl.createEl("button", {
			text: "云端转录（百炼）",
			attr: { type: "button" },
		});
		this.cloudButton.hidden = true;
		this.cloudButton.addEventListener("click", () => {
			const audio = this.pendingTranscription;
			if (!audio || audio.requiresDownload) return;
			const apiKey = this.cloudSecretId
				? this.app.secretStorage.getSecret(this.cloudSecretId)?.trim()
				: undefined;
			if (!apiKey || apiKey.startsWith("sk-sp-")) {
				this.report("请先选择北京地域的普通百炼 API Key。");
				return;
			}
			this.startTranscription({ kind: "bailian", audio, apiKey });
		});
		this.preview = this.contentEl.createEl("textarea", {
			cls: "agent-client-media-preview",
			attr: { readonly: "", "aria-label": "Source material preview" },
		});
		const agents = this.chat.agents();
		if (!agents.some((agent) => agent.id === this.agentId))
			this.agentId = this.chat.defaultAgentId();
		new Setting(this.contentEl)
			.setName("Result")
			.addButton((button) =>
				button
					.setButtonText("Save as note")
					.onClick(() => void this.save()),
			)
			.addDropdown((dropdown) => {
				for (const agent of agents)
					dropdown.addOption(agent.id, agent.displayName);
				dropdown.setValue(this.agentId ?? "").onChange((agentId) => {
					this.agentId = agentId;
				});
			})
			.addButton((button) =>
				button
					.setButtonText("Summarize with agent")
					.setCta()
					.onClick(() => void this.summarize()),
			);
		this.unsubscribeTask = this.transcription.subscribe((state) =>
			this.renderTask(state),
		);
		this.reading.subscribe((state) => this.renderRead(state), view.signal);
		this.sourceInput.disabled = this.readButton.disabled =
			this.reading.running;
		if (restoreRead) this.renderRead(read);
		else if (source && !this.followingTask) this.readLink(source);
	}

	onClose(): void {
		this.closed = true;
		this.view?.abort();
		this.discardRecording = true;
		this.unsubscribeTask?.();
		this.unsubscribeTask = undefined;
		if (this.recorder?.state === "recording") this.recorder.stop();
		this.stream?.getTracks().forEach((track) => track.stop());
		this.contentEl.empty();
	}

	private async record(button: HTMLButtonElement): Promise<void> {
		if (this.recorder?.state === "recording") {
			this.recorder.stop();
			return;
		}
		if (this.reading.running || this.recorder || this.microphoneRequest)
			return;
		if (this.transcription.current?.phase === "running") {
			this.report("已有转录正在进行。");
			return;
		}
		this.microphoneRequest = true;
		this.discardRecording = false;
		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: true,
			});
			if (this.closed || this.discardRecording) {
				stream.getTracks().forEach((track) => track.stop());
				return;
			}
			this.stream = stream;
			const recorder = new MediaRecorder(stream);
			this.recorder = recorder;
			const chunks: Blob[] = [];
			recorder.ondataavailable = (event) => {
				if (event.data.size) chunks.push(event.data);
			};
			recorder.onerror = () => {
				this.discardRecording = true;
				this.report("Recording failed.");
			};
			recorder.onstop = () => {
				stream.getTracks().forEach((track) => track.stop());
				this.stream = undefined;
				this.recorder = undefined;
				button.setText("Record");
				if (!this.closed && !this.discardRecording && chunks.length) {
					const blob = new Blob(chunks, { type: recorder.mimeType });
					const suffix = recorder.mimeType.includes("mp4")
						? ".m4a"
						: recorder.mimeType.includes("ogg")
							? ".ogg"
							: ".webm";
					this.startTranscription({
						kind: "file",
						file: blob,
						title: "Recording " + new Date().toLocaleString(),
						extension: suffix,
					});
				}
			};
			recorder.start();
			this.followingTask = false;
			this.clearSourceResult();
			button.setText("Stop and transcribe");
			this.report("Recording…");
		} catch (error) {
			this.stream?.getTracks().forEach((track) => track.stop());
			this.stream = undefined;
			this.recorder = undefined;
			this.report(
				error instanceof Error
					? error.message
					: "Could not start recording.",
			);
		} finally {
			this.microphoneRequest = false;
		}
	}

	private startTranscription(input: TranscriptionInput): void {
		if (this.reading.running || this.recorder || this.microphoneRequest) {
			this.report("Finish the current recording or task first.");
			return;
		}
		if (!this.transcription.start(input, this.tools)) {
			this.report("已有转录正在进行。");
			return;
		}
		this.reading.clearResult();
		this.clearSourceResult();
		this.followingTask = true;
		this.renderTask(this.transcription.current);
	}

	private readLink(link: SourceLink): void {
		if (this.reading.running) return;
		if (this.recorder || this.microphoneRequest) {
			this.report("Finish the current recording or task first.");
			return;
		}
		this.followingTask = false;
		this.clearSourceResult();
		void this.reading.start(link);
	}

	private renderRead(state: SourceReadState): void {
		this.sourceInput.disabled = this.readButton.disabled =
			state.phase === "running";
		if (this.followingTask) return;
		this.showReadProgress(state);
		if (state.phase === "running") {
			this.report("关闭窗口后会在后台继续读取，重新打开即可查看。");
			return;
		}
		if (state.phase !== "ready") {
			this.report(state.detail);
			return;
		}
		if ("audioUrl" in state.result) {
			this.pendingTranscription = state.result;
			this.report(state.result.title);
		} else {
			this.showMaterial(state.result);
			this.report("Ready to preview or save.");
		}
		this.renderTask(this.transcription.current);
	}

	private clearSourceResult(): void {
		this.showReadProgress(undefined);
		this.pendingTranscription = undefined;
		this.transcribeButton.hidden = true;
		this.cloudButton.hidden = true;
		this.showMaterial(undefined);
	}

	private showMaterial(material: Material | undefined): void {
		this.material = material;
		this.preview.value = material ? materialMarkdown(material) : "";
	}

	private renderTask(state: TranscriptionState | undefined): void {
		this.transcribeButton.hidden = !this.pendingTranscription;
		this.cloudButton.hidden =
			!this.pendingTranscription ||
			Boolean(this.pendingTranscription.requiresDownload);
		this.transcribeButton.disabled = this.cloudButton.disabled =
			state?.phase === "running";
		this.transcribeButton.title =
			state?.phase === "running" ? "已有转录正在进行。" : "";
		if (!this.followingTask || !state) return;
		if (state.phase === "ready") {
			this.showMaterial(state.material);
			this.report(`${state.title} · 转录完成，可以预览、保存或摘要。`);
		} else {
			this.report(`${state.title} · ${state.detail}`);
		}
	}

	private async save(): Promise<void> {
		if (!this.material) {
			this.report("Read a source or transcribe audio first.");
			return;
		}
		try {
			const path = await this.saveMaterial(this.material);
			new Notice(`Saved ${path}`);
		} catch (error) {
			this.report(error instanceof Error ? error.message : String(error));
		}
	}

	private async ensureOutputFolder(): Promise<void> {
		const vault = this.app.vault;
		for (const path of ["Resources", MEDIA_OUTPUT_FOLDER]) {
			if (vault.getAbstractFileByPath(path) instanceof TFolder) continue;
			try {
				await vault.createFolder(path);
			} catch (error) {
				if (!(vault.getAbstractFileByPath(path) instanceof TFolder))
					throw error;
			}
		}
	}

	private availableOutputPath(prefix: string, title: string): string {
		const name =
			title
				.replace(/[\\/:*?"<>|#[\]\r\n]/g, "-")
				.trim()
				.slice(0, 100) || "Source material";
		const base = normalizePath(
			`${MEDIA_OUTPUT_FOLDER}/${prefix} - ${name}`,
		);
		let path = base + ".md";
		for (let index = 2; this.app.vault.getAbstractFileByPath(path); index++)
			path = `${base} (${index}).md`;
		return path;
	}

	private async saveMaterial(material: Material): Promise<string> {
		await this.ensureOutputFolder();
		const path = this.availableOutputPath("Media", material.title);
		await this.app.vault.create(path, materialMarkdown(material));
		return path;
	}

	private async summarize(): Promise<void> {
		if (this.summarizing) return;
		const material = this.material;
		const agentId = this.agentId;
		if (!material || !agentId) {
			this.report("Read a source and select an agent first.");
			return;
		}
		this.summarizing = true;
		try {
			await this.ensureOutputFolder();
			const notePath =
				materialMarkdown(material).length > INLINE_SUMMARY_LIMIT
					? await this.saveMaterial(material)
					: undefined;
			if (notePath) new Notice(`Saved source material to ${notePath}`);
			const summaryPath = this.availableOutputPath(
				"Summary",
				material.title,
			);
			await this.chat.start(
				agentId,
				summaryPrompt(material, { notePath, summaryPath }),
			);
			this.close();
		} catch (error) {
			this.report(error instanceof Error ? error.message : String(error));
		} finally {
			this.summarizing = false;
		}
	}

	private report(text: string): void {
		if (!this.closed) this.status.setText(text);
	}
}
