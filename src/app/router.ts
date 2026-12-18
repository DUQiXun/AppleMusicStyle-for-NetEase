// 壳内路由用 memory history（六批#root 死亡自查措施：hash 变更可能触发原生路由
// 响应导致原生树卸载——壳对 location 的任何写入都是风险面，memory 模式零触碰）
import { createRouter, createMemoryHistory, type RouteRecordRaw } from "vue-router";

const routes: RouteRecordRaw[] = [
	{ path: "/", name: "home", component: () => import("./views/Home.vue") },
	{ path: "/browse", name: "browse", component: () => import("./views/Browse.vue") },
	{ path: "/radio", name: "radio", component: () => import("./views/Radio.vue") },
	{ path: "/library", name: "library", component: () => import("./views/Library.vue") },
	{ path: "/search/:kw?", name: "search", component: () => import("./views/Search.vue") },
	{ path: "/playlist/:id", name: "playlist", component: () => import("./views/Playlist.vue") },
	{ path: "/album/:id", name: "album", component: () => import("./views/Album.vue") },
	{ path: "/artist/:id", name: "artist", component: () => import("./views/Artist.vue") },
	{ path: "/settings", name: "settings", component: () => import("./views/Settings.vue") },
	{ path: "/:pathMatch(.*)*", redirect: "/" },
];

export const router = createRouter({
	history: createMemoryHistory(),
	routes,
});
