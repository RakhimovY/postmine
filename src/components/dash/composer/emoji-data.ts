


export type EmojiEntry = { emoji: string; keywords: string };
export type EmojiCategory = { id: string; label: string; icon: string; items: readonly EmojiEntry[] };

const entries = (list: string): EmojiEntry[] => list.split(';').map((pair) => {
  const [emoji, keywords] = pair.trim().split(' ', 2);
  return { emoji, keywords: (keywords ?? '').replace(/_/g, ' ') };
});

export const EMOJI_CATEGORIES: readonly EmojiCategory[] = [
  {
    id: 'frequent', label: 'Frequently used', icon: '👍',
    items: entries('👍 thumbs_up_like;😀 grin_smile;😘 kiss;😍 heart_eyes_love;😆 laugh;😜 wink_tongue;😅 sweat_smile;😂 joy_laugh_tears;😱 scream;❤️ heart_love;✨ sparkles_star;🔥 fire_hot;🚀 rocket_launch;👀 eyes_look;🙌 raised_hands_celebrate'),
  },
  {
    id: 'people', label: 'Smileys & People', icon: '😀',
    items: entries('😀 grin_smile;😃 smile_happy;😄 smile_happy;😁 beam_grin;😆 laugh;😅 sweat_smile;😂 joy_laugh_tears;🤣 rofl_laugh;🙂 slight_smile;🙃 upside_down;😉 wink;😊 blush_smile;😇 halo_innocent;🥰 hearts_love;😍 heart_eyes_love;🤩 star_struck;😘 kiss;😋 yum;😎 cool_sunglasses;🥳 party;🤔 thinking;🤫 shush;🤯 mind_blown;😭 cry_sob;😤 steam_triumph;😴 sleep;🙏 pray_thanks;👏 clap;🤝 handshake;💪 muscle_strong;👋 wave_hello;👌 ok;✌️ victory_peace;🤞 fingers_crossed;🫶 heart_hands'),
  },
  {
    id: 'nature', label: 'Animals & Nature', icon: '🐶',
    items: entries('🐶 dog;🐱 cat;🐼 panda;🦊 fox;🐻 bear;🦋 butterfly;🌿 herb_plant;🌸 blossom_flower;🌼 flower;🌻 sunflower;🌈 rainbow;⭐ star;☀️ sun;🌙 moon;🌊 wave_ocean'),
  },
  {
    id: 'food', label: 'Food & Drink', icon: '🍎',
    items: entries('🍎 apple;🍓 strawberry;🍕 pizza;🍔 burger;🍟 fries;🍜 noodles_ramen;🍩 donut;🍪 cookie;☕ coffee;🍷 wine;🍺 beer;🎂 cake_birthday'),
  },
  {
    id: 'travel', label: 'Travel & Places', icon: '🚗',
    items: entries('🚗 car;✈️ plane_travel;🚀 rocket_launch;🚲 bike;🏝️ island_beach;🏔️ mountain;🌇 city_sunset;🗺️ map;🏠 home_house;🏢 office_building'),
  },
  {
    id: 'objects', label: 'Objects', icon: '💡',
    items: entries('💡 idea_bulb;📱 phone_mobile;💻 laptop_computer;📷 camera_photo;🎧 headphones_music;📚 books;✏️ pencil_write;🔑 key;📈 chart_growth;💰 money_bag;🎯 target_goal;🛠️ tools_build;📌 pin;🎉 party_tada'),
  },
  {
    id: 'symbols', label: 'Symbols', icon: '❤️',
    items: entries('❤️ heart_red_love;💛 heart_yellow;💚 heart_green;💙 heart_blue;💜 heart_purple;✅ check_done;❌ cross_no;➡️ arrow_right;💯 hundred;🔥 fire_hot;⚡ zap_lightning;❓ question;❗ exclamation;♻️ recycle'),
  },
];

/** The reference uses a compact catalogue on desktop and a denser face grid in phone replies. */
const REPLY_OMITTED: Record<string, readonly string[]> = {
  people: ['🤣', '😴', '👋', '👌', '✌️', '🤞', '🫶'],
  nature: ['🌊'], food: ['🍺', '🎂'], travel: ['🏠', '🏢'],
  objects: ['📈', '💰', '🎯', '🛠️', '📌', '🎉'], symbols: ['⚡', '❓', '❗', '♻️'],
};
export const REPLY_EMOJI_CATEGORIES: readonly EmojiCategory[] = EMOJI_CATEGORIES.map((group) => {
  const items = group.items.filter((item) => !REPLY_OMITTED[group.id]?.includes(item.emoji));
  if (group.id === 'people') items.push({ emoji: '😺', keywords: 'cat smile' });
  return { ...group, items };
});

export const DENSE_REPLY_EMOJI_CATEGORIES: readonly EmojiCategory[] = REPLY_EMOJI_CATEGORIES.map((group) => {
  if (group.id === 'frequent') return { ...group, items: group.items.filter((item) => ['👍', '😀', '😘', '😆', '😜', '😅', '😂', '😱'].includes(item.emoji)) };
  if (group.id !== 'people') return group;
  return { ...group, items: entries('😀 grin_smile;😃 smile_happy;😄 smile_happy;😆 laugh;😅 sweat_smile;🤣 rofl_laugh;😂 joy_laugh_tears;🙂 slight_smile;🙃 upside_down;😉 wink;😊 blush_smile;😇 halo_innocent;🥰 hearts_love;😍 heart_eyes_love;🤩 star_struck;😘 kiss;😗 kiss;😚 kiss;😋 yum;😗 kiss;😙 kiss;😋 yum;😛 tongue;😜 wink_tongue;😑 expressionless;😶 speechless;🫢 gasp;🤫 shush;😱 scream;😶 speechless;😳 flushed;🫠 melting;😵 dizzy;😒 unamused;😐 neutral;😶 speechless;😌 relieved;😔 pensive;😬 grimace;😮 surprised;😞 disappointed;😔 pensive;😓 sweat;😯 surprised;😌 relieved;😔 pensive;😢 cry;😪 sleepy;😷 mask;🤒 sick;🤧 sneeze;🤢 sick;🤮 sick;😖 confounded;🥵 hot;🥶 cold;😮‍💨 sigh;😤 steam_triumph;🤡 clown;🤠 cowboy;🥳 party;🥸 disguise;😎 cool_sunglasses;🤓 nerd') };
});

export const EMOJI_SKIN_TONES = [
  { modifier: '', color: '#ffcb36' }, { modifier: '🏻', color: '#f2d1aa' },
  { modifier: '🏼', color: '#d9ab85' }, { modifier: '🏽', color: '#a87550' },
  { modifier: '🏾', color: '#684933' }, { modifier: '🏿', color: '#493126' },
] as const;
