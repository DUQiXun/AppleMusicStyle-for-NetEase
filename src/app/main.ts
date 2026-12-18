import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router";

export function mountShell(host: HTMLElement) {
	const app = createApp(App);
	app.use(router);
	app.mount(host);
	return app;
}
