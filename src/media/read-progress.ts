import type { SourceReadState } from "./source-read-task";
import type { ReadStage } from "./source-reader";

// The bar counts completed steps, never estimated time or downloaded bytes.
const steps: Record<ReadStage, [string, number, number]> = {
	validate: ["校验链接", 1, 1],
	"media-link": ["识别音视频链接", 2, 2],
	"fetch-page": ["获取网页", 2, 3],
	"parse-page": ["解析正文和媒体链接", 3, 3],
	"fetch-transcript": ["获取节目文字稿", 2, 3],
	"parse-transcript": ["解析节目文字稿", 3, 3],
	"check-captions": ["检查视频字幕", 2, 4],
	"fetch-captions": ["获取字幕", 3, 4],
	"parse-captions": ["解析字幕", 4, 4],
};

export function mountReadProgress(parent: HTMLElement, view: AbortSignal) {
	const panel = parent.createDiv({ cls: "agent-client-read-progress" });
	panel.hidden = true;
	const row = panel.createEl("div");
	const label = row.createEl("strong", { attr: { "aria-live": "polite" } });
	const elapsed = row.createEl("span");
	const bar = panel.createEl("progress", {
		attr: { "aria-label": "读取进度" },
	});
	let timer: number | undefined;
	const stop = () => {
		if (timer !== undefined) window.clearInterval(timer);
		timer = undefined;
	};
	view.addEventListener("abort", stop, { once: true });

	return (state?: SourceReadState) => {
		stop();
		panel.hidden = !state || state.phase === "cancelled";
		if (panel.hidden || !state) return;
		const [name, step, total] = steps[state.stage];
		const running = state.phase === "running";
		const text = running
			? `第 ${step} / ${total} 步 · 正在${name}`
			: state.phase === "failed"
				? name + "失败"
				: "读取完成";
		label.setText(text);
		bar.hidden = state.phase === "failed";
		bar.max = total;
		bar.value = state.phase === "ready" ? total : step - 1;
		bar.setAttribute("aria-valuetext", text);
		elapsed.hidden = !running;
		if (running) {
			const tick = () => {
				const seconds = Math.floor(
					(Date.now() - state.startedAt) / 1000,
				);
				elapsed.setText(`已用 ${seconds} 秒`);
			};
			tick();
			timer = window.setInterval(tick, 1000);
		}
	};
}
