// 网易云客户端内部数据形状（取证：amll-bncm/packages/bncm/src/utils/ncm-play-queue.ts
// 文件头注释 + amui/src/topbar.ts CDP 实测 + 客户端 webdata/file/playingList 持久化结构）

export interface NCMArtist {
	id?: string | number;
	name: string;
}

export interface NCMAlbum {
	id?: string | number;
	name?: string;
	picUrl?: string;
}

export interface NCMTrack {
	id: string | number;
	name: string;
	duration?: number; // ms
	artists?: NCMArtist[];
	album?: NCMAlbum;
}

export interface NCMQueueItem {
	id: string | number;
	resourceId?: string | number;
	trackId?: string | number;
	track?: NCMTrack;
	href?: string;
	text?: string;
	scene?: string;
	resourceType?: string;
	displayOrder?: number;
	randomOrder?: number;
	isPlayedOnce?: boolean;
	ai?: string;
	aiRcmd?: boolean;
	localTrack?: Record<string, unknown>;
	fromInfo?: Record<string, unknown>;
	referInfo?: Record<string, unknown>;
}

export interface NCMPlaying {
	playId?: string | number;
	playingState?: number;
	resourceName?: string;
	resourceArtists?: NCMArtist[];
	resourceTrackId?: string | number;
	resourceCoverUrl?: string;
	playingMode?: string;
	curPlaying?: { resourceId?: string | number; track?: NCMTrack };
	// 音量字段运行时探测（REFERENCE §8.3），不确定形状，宽松可选
	volume?: number;
	paused?: boolean;
}

export interface NCMState {
	playing?: NCMPlaying;
	playingList?: { curPlayingList?: NCMQueueItem[] };
	"async:hostResource"?: { likeTracksMap?: Record<string, unknown> };
	[key: string]: any;
}

export type PlayingMode =
	| "playOrder"
	| "playCycle"
	| "playOneCycle"
	| "playRandom"
	| "playAi";
