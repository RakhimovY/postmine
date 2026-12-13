export type BookmarkMedia = {
  type: 'photo' | 'video' | 'animated_gif';
  url: string | null;
  preview_url: string | null;
  alt: string | null;
};

export type BookmarkMetrics = {
  likes: number;
  reposts: number;
  replies: number;
  views: number | null;
};



export type BookmarkUrlEntity = {
  url: string;
  expandedUrl: string;
  displayUrl: string;
};

export type BookmarkItem = {
  x_post_id: string;
  author_id: string;
  author_username: string;
  author_name: string;
  author_avatar_url: string | null;
  author_verified: boolean;
  text: string;
   
  url_entities: BookmarkUrlEntity[] | null;
  post_url: string;
  media: BookmarkMedia[];
  metrics: BookmarkMetrics;
  lang: string | null;
  posted_at: string;
};



export type BookmarkRow = BookmarkItem & {
  id: string;
  workspace_id: string;
  user_id: string;
  first_seen_at: string;
  last_seen_at: string;
  created_at: string;
  updated_at: string;
};
