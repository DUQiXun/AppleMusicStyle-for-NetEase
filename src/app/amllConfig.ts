// 与 AMLL 插件（bncm）的配置桥通信。
// AMLL 侧在 components/config/bridge.ts 监听 amll-config-set / amll-config-get 事件，
// 直接读写它自己的 jotai globalStore，所以这里的改动会即时作用到已挂载的歌词页背景。
export function amllGet(key: string): Promise<any> {
	return new Promise((resolve) => {
		const replyId = Math.random().toString(36).slice(2);
		let settled = false;
		const onReply = (ev: Event) => {
			const d = (ev as CustomEvent).detail;
			if (d && d.replyId === replyId) {
				settled = true;
				window.removeEventListener("amll-config-reply", onReply);
				resolve(d.value);
			}
		};
		window.addEventListener("amll-config-reply", onReply);
		window.dispatchEvent(
			new CustomEvent("amll-config-get", { detail: { key, replyId } }),
		);
		setTimeout(() => {
			if (settled) return;
			window.removeEventListener("amll-config-reply", onReply);
			resolve(undefined);
		}, 900);
	});
}

export function amllSet(key: string, value: any) {
	window.dispatchEvent(
		new CustomEvent("amll-config-set", { detail: { key, value } }),
	);
}
