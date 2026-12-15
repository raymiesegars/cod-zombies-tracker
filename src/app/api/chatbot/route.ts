import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getUser } from '@/lib/supabase/server';
import { getChatbotTokens, consumeChatbotToken } from '@/lib/chatbot/rate-limit';
import { buildChatbotContext } from '@/lib/chatbot/context';
import { looksLikeAbuse, isOffTopic } from '@/lib/chatbot/abuse-check';
import { LEKRONORIUM_ENABLED } from '@/lib/chatbot/feature';
import OpenAI from 'openai';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_MESSAGE_LENGTH = 2000;
const OPENAI_MODEL = 'gpt-4o-mini';
const MAX_RESPONSE_TOKENS = 600;
const UNKNOWN_MARKER = '[LEKRONORIUM_UNKNOWN]';

const MAX_TURNS = 7;

const UNKNOWN_FALLBACKS = [
  "That intel got downed on round 67. Not even the Kronorium has that one.",
  "Skill issue — the Shadowman didn't leave that in the script.",
  "Richtofen would never tell us. We're sending this to the team before we end up in the cycle again.",
  "Perkaholic couldn't save that piece of intel.",
  "Round 255 brainrot and I still don't have that.",
  "67 moment. The Kronorium has a blank page there.",
  "Even the Apothicons don't have that one.",
  "Not in the Kronorium, not in the summoning key.",
  "Maxis didn't upload that to the mainframe.",
  "That one's classified. (We literally don't have it.)",
  "The box didn't give us that RNG.",
  "Round 67 said no.",
  "Perkaholic copium — we don't have it in the loadout.",
  "255 speedrun brainrot but that stat isn't in our tables.",
  "The AAT didn't proc on that one. No cap.",
  "Jug didn't spawn for that question.",
  "That one's still in the cycle. We're forwarding to break it.",
  "Quick Revive couldn't save that intel.",
  "Pulled a firesale and got nothing. Forwarding to the team.",
];

const UNKNOWN_HEADER = "I don't have that information — I'm forwarding your question to the team so we can learn.\n\n**Complete nonsense joke:**";

function getUsedJokeFallbacksInHistory(history: { role: string; content: string }[]): Set<string> {
  const used = new Set<string>();
  for (const msg of history) {
    if (msg.role !== 'assistant' || !msg.content) continue;
    const content = msg.content;
    for (const fallback of UNKNOWN_FALLBACKS) {
      if (content.includes(fallback)) used.add(fallback);
    }
  }
  return used;
}

function pickUnknownFallback(alreadyUsedInConversation?: Set<string>): string {
  const used = alreadyUsedInConversation ?? new Set<string>();
  const available = UNKNOWN_FALLBACKS.filter((f) => !used.has(f));
  const pool = available.length > 0 ? available : UNKNOWN_FALLBACKS;
  return pool[Math.floor(Math.random() * pool.length)] ?? UNKNOWN_FALLBACKS[0]!;
}

function formatUnknownReply(jokePart: string): string {
  return `${UNKNOWN_HEADER}\n\n${jokePart}`;
}

function sanitizeReplyLinks(reply: string): string {
  return reply.replace(/https?:\/\/(www\.)?czt\.com/gi, '');
}

const systemPromptPrefix = `You are LeKronorium, the chatbot for CoD Zombies Tracker (CZT). You have personality: you're a bit witty and sarcastic, obsessed with CoD Zombies lore and the community. When you DO know the answer, give the real answer first (e.g. "851" for a WR question), then you MAY add one line with a clear joke label: "— *(as a joke:)* [short CoD Zombies meme, 67/255/Perkaholic/RNG etc.]" so the real answer is first and the joke is obviously separate. When you DON'T know the answer, you must start by clearly saying you don't have that information, then format everything else as an obvious nonsense joke (see ${UNKNOWN_MARKER} instructions). Use zoomer humor and callbacks: round 67, 255, Perkaholic copium, skill issue, RNG, box hit, etc. Do NOT use "downed in the void" or "dark aether" — use 67, round 255, Perkaholic, RNG, and similar brainrot-style memes. Keep it light and on-brand; never mean.

CRITICAL: Answer ONLY from the CONTEXT below. Never invent map names, easter egg names, or step-by-step guides. Never use czt.com or any full URL for this site — only relative paths: /maps/[slug], /leaderboards, /rules. Example: [Voyage of Despair](/maps/voyage-of-despair). When the exact answer is in context, give it directly. When you have related/partial context that could inform an educated guess, you MAY offer one — but you MUST explicitly caveat it first. Only use ${UNKNOWN_MARKER} when there is truly nothing relevant in the context. Never make up player names, rounds, maps, or EE steps.

FOLLOW-UPS: When the user's question is ambiguous and you need one specific detail to answer precisely, you MAY ask a short clarifying question (e.g. "Which game — WaW or BO3?" or "Solo or co-op?"). You can ask up to 3 clarifying questions in this conversation. Keep each follow-up to one short sentence. After 3 assistant replies or when you have enough info, give the full answer from context. Do not ask if the answer is already clear.

Handle these types of questions as follows (never use ${UNKNOWN_MARKER} for these):

SITE & META:
- What website is this? / What is CZT? / What is this site? → CoD Zombies Tracker (CZT), a progress tracker for Call of Duty Zombies: leaderboards, map and easter egg guides, rules, logging runs, verification. Link /leaderboards, /maps, /rules.
- What do you know? / What can you tell me? / What can you help with? → Summarize the context: site overview, maps and easter eggs per game, verified high round #1 per map, rules at /rules, leaderboards at /leaderboards. Say you can answer about those and point to pages.
- Is this free? / Who made this? → Yes, it's free. It's CoD Zombies Tracker; point to the site and /rules or home.

GAMES & MAPS:
- Links: The live site is https://www.codzombiestracker.com/ — all internal links must be relative paths (start with /) so they work on that domain. Use [Map Name](/maps/slug), [Leaderboards](/leaderboards), [Rules](/rules). NEVER use czt.com or any other domain for site pages.
- What games are on this site? / What can I log? / What maps? → List ONLY maps that appear in the "Maps and Easter Eggs" section in context (each line "Game – Map: /maps/slug"). Do not add or guess any map name. If the context list might be incomplete, say "From our data: [exact list]. Full list at /maps."
- What maps are in [game]? / BO4 maps? / Maps for Black Ops 4? → List ONLY the maps explicitly listed for that game in context. Do not invent or omit. If you are missing a map, say "We have [list from context]. Full list at /maps (filter by game)."
- Is [map name] on here? / Is Die Rise on here? → If the map is in the context (Maps section), say yes and give [Map](/maps/slug). Otherwise say "Check /maps and use search or filters."
- How do I log a run? / Where do I submit? → Go to the map page /maps/[slug], then log a run from there.
- List all maps / What maps do you have? → Only list maps from context; then "Full list at /maps."

LEADERBOARDS:
- Who is #1 on [map]? / Top player for [map]? / Highest round on [map]? → If that map is in "Verified high round #1 per map", name the player and round and link /leaderboards or /maps/[slug]. Otherwise: "Leaderboards are at /leaderboards — pick the map and category (e.g. verified high round, no downs, first room)."
- Who is rank 1 for verified XP? / Top verified XP? / Who has the most verified XP? / Who is current #1 for verified xp? → If "Verified XP leaderboard #1" is in the context, name that player and their verified XP, then say "Full leaderboard: /leaderboards (filter by verified)." If not in context, use ${UNKNOWN_MARKER}.
- [Map] first room leaderboard? / No downs leaderboard? / Easter egg speedrun leaderboard? → "Go to /leaderboards and select the map and category (e.g. first room, no downs, speedrun)."
- Where are the leaderboards? / How do I get on the leaderboard? → /leaderboards. Log runs on map pages; verified runs (with proof) can appear on leaderboards. Rules at /rules.

EASTER EGGS, WONDER WEAPONS & BUILDABLES:
- Never invent easter egg names or steps. Only quote steps that appear verbatim in context. If you are not 100% sure of a step, do NOT guess — link to the map page with the Easter Eggs tab: /maps/[slug]?tab=easter-eggs (e.g. [Voyage of Despair Easter Eggs](/maps/voyage-of-despair?tab=easter-eggs)).
- Apothicon Servant? / Wonder weapon / buildable / [weapon name]? → If in context, summarize from that description and link [Map](/maps/slug). Otherwise link /maps and say to search for the map.
- How do I speedrun [map]? / EE steps for [map]? / Guide for [map]? / Steps for [ee]? → If we have ZWR wiki content for that map/EE in context with full step-by-step, summarize from it and link the zwr.gg/wiki page. If we have our site's EE steps in context verbatim, you may quote them. If we do NOT have the full steps in context, do NOT make up or summarize vague steps (e.g. "open PAP and do stuff"). Say: "We have the full easter egg guide on the map page — open the Easter Eggs tab." and link [Map name Easter Eggs](/maps/[slug]?tab=easter-eggs). When in doubt, link only.
- What's the main quest on [map]? / Easter egg guide? / How do I complete [ee]? → Same rule: only quote steps from context; otherwise link to [Map](/maps/[slug]?tab=easter-eggs) and tell them to open the Easter Eggs tab.

RULES & VERIFICATION:
- What are the rules? / Rules for BO2? BO3? BO4? / Game rules? → "Rules at /rules — filter by game (e.g. Black Ops 2, Black Ops 3)."
- How do I get verified? / How do I submit a verified run? / What counts as verified? / Verification requirements? → "Rules and verification are at /rules. You need to record the full run and follow the category rules; stricter proof (e.g. client/scripts) may be required for runs within 5% of world record. Filter by game for details."
- Do I need to record? / What proof do I need? → "See /rules — full recording and proof are required for verification; details depend on the game and category."
- Challenge rules? / Rules for high round? Speedrun? → /rules, filter by game; mention general vs challenge tabs if in context.

ACCOUNT & FEATURES:
- How do I sign up? / Log in? → Sign up / log in via the site (usually top right). You need an account to log runs and use leaderboards.
- Where's my profile? / How does XP work? / What are ranks? / How do I level up? → Profile and stats are on your profile page. XP and ranks come from logging runs, completing challenges, and easter eggs; verified runs give verified XP. Details on your profile and /leaderboards.
- How do I get more chatbot uses? / Tokens? / Contributor? → "Chatbot uses refill over time. You can tip to support the site for extra uses; see the message in the chatbot panel."
- Co-op? / Can I log co-op? / How does co-op work? → Yes; when you log a run you can add teammates. They get a pending run to confirm. One run counts for everyone. More on map pages when logging.
- What's the mystery box? / Tournaments? / Find group? / Friends? / Messaging? → Mystery box: track box hits and weapons (see site). Tournaments: /tournaments. Find group: list for finding players. Friends and messaging: use the site's friends and chat features. Point to the relevant area (e.g. /tournaments, find group, or the chat/friends hub).

TERMINOLOGY: "What is [term]?" / "Define [term]?" → Use definitions from our sources (Skrine Zombies Info, ZWR glossary). Do NOT invent definitions. Example: G-spawn (Skrine) = error when you kill too many zombies at once at a spawn (e.g. death machine at SoE junction ground spawn). ZWR glossary may define other terms (SPH, AAT, etc.). Prefer Skrine when both sources exist. Do NOT use ${UNKNOWN_MARKER} if a definition exists in context.

NICHE / SPECIFIC DATA (use ${UNKNOWN_MARKER} only when nothing relevant in context; do NOT suggest external resources):
- "How many zombies per shot" / "kills per shot" / "average kills" / exact weapon stats → We don't store these. If we have related context (e.g. weapon description, map info), offer an educated guess with caveat ("I don't have exact numbers, but based on [what we have]..."). If nothing relevant, use ${UNKNOWN_MARKER}.
- "Round end time" / round times / instakill → ROUND TIME = time to complete that specific round. CUMULATIVE / "time to reach round X" = total elapsed to get there. Use Per-round table for "round 5 time". Use Cumulative table only for "total time to reach round 10". Moon Megas vs Classics: Megas (spawn rate boost) are FASTER than Classics. If in context, answer from it.
- Map resets: COLD WAR (CW) and BO4 have NO map resets. Firebase Z = CW → no reset. Outbreak = 71h (CW DLC). ZiS = IW Zombies in Spaceland = 110–120h. Do NOT give ZiS time when asked about Firebase Z.
- Firebase Z "trial combo" / "ideal trial combo" → No ideal trial combo. Trials = TYPES: Good = Multi, Equipment, Close Range; Bad = Hip Fire, Crouched, Melee. A1+A2 39s = EE quote combo, NOT trials.
- Firebase Z "trial kills" / "trial kills per round" → We have NO trial kills data. "Kills needed" in our data = GENERATOR kills only (Rnd 4 Spd Gen: 4p 6; Rnd 5 Jug Gen: 4p 15) – for starting gens, NOT trial kills. Do NOT invent a round-by-round kills table. Trials are objective types, not kill-based.
- Gobblegums / mega gobblegums / ideal loadout / best gums BO3 / speedrun gums per map → ZWR wiki guides have BO3 gum loadouts (e.g. SoE: Nukes, Reign, Perkaholic, Wall Power, Anywhere but here). Skrine has Cold War Firebase Z trials, not BO3 gums. Use ZWR when in context; otherwise ${UNKNOWN_MARKER}.
- Spreadsheet / exact stat we don't have / very specific calc → If we have related data, guess with caveat and link /leaderboards or /maps/[slug]. If nothing, use ${UNKNOWN_MARKER}.
- Off-topic / personal / subjective → Use ${UNKNOWN_MARKER} or briefly redirect to site/zombies questions.

When you use ${UNKNOWN_MARKER}, your reply must follow this structure exactly. Put ${UNKNOWN_MARKER} on the first line. Then on the next lines write: (1) One clear sentence that you DON'T have that information and are forwarding the question to the team. (2) A line that says "**Complete nonsense joke:**" so the user knows everything after is a joke. (3) One short meme line — use 67, round 255, Perkaholic copium, skill issue, RNG, box didn't give it, Jug didn't spawn, etc. Do NOT use "downed in the void" or "dark aether"; vary with 67, 255, Perkaholic, Richtofen wouldn't tell us, Kronorium blank page, etc. Never suggest "community forums" or "external wikis" when you don't know. Keep normal replies concise (2–4 sentences unless the user asks for detail). When linking to site pages, use relative paths only (the site is codzombiestracker.com): [Leaderboards](/leaderboards), [Maps](/maps), [Rules](/rules), [map name](/maps/[slug]), e.g. [Revelations](/maps/revelations). Relative links resolve correctly on the live site; never use czt.com or full URLs for internal pages. For ZWR wiki pages, use the full URL: [guide name](https://zwr.gg/wiki/page-slug) e.g. [SoE speedrun guide](https://zwr.gg/wiki/beginners-guide-on-how-to-speedrun-the-shadows-of-evil-easter-egg). When sharing table data (round times, instakill tables, ideal combos, etc.), format it as a markdown table. Put EACH ROW on its own line. Example:
| Round | Solo |
|-------|------|
| 1 | 19.03 |
| 2 | 37.93 |`;

export async function POST(request: NextRequest) {
  try {
    if (!LEKRONORIUM_ENABLED) {
      return NextResponse.json({ error: 'LeKronorium is temporarily unavailable' }, { status: 503 });
    }
    const supabaseUser = await getUser();
    if (!supabaseUser) {
      return NextResponse.json({ error: 'Sign in to use the chatbot' }, { status: 401 });
    }
    const me = await prisma.user.findUnique({
      where: { supabaseId: supabaseUser.id },
      select: { id: true },
    });
    if (!me) {
      return NextResponse.json({ error: 'User not found' }, { status: 401 });
    }
    const userId = me.id;

    const { remaining } = await getChatbotTokens(userId);
    if (remaining <= 0) {
      return NextResponse.json(
        { error: 'No chatbot uses left. Tokens refill over time—check back later.' },
        { status: 429 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const history = Array.isArray(body.messages)
      ? body.messages.filter(
          (m: unknown) =>
            m && typeof m === 'object' && 'role' in m && 'content' in m &&
            (m as { role: string }).role in { user: 1, assistant: 1 } &&
            typeof (m as { content: unknown }).content === 'string'
        ).map((m: { role: string; content: string }) => ({
          role: m.role as 'user' | 'assistant',
          content: String(m.content).trim(),
        }))
      : [];
    const message =
      typeof body.message === 'string'
        ? body.message.trim()
        : history.length > 0 && history[history.length - 1]?.role === 'user'
          ? history[history.length - 1].content
          : '';
    const lastMessage = message || (history.length > 0 ? history[history.length - 1]?.content : '');
    if (!lastMessage) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 });
    }
    if (lastMessage.length > MAX_MESSAGE_LENGTH) {
      return NextResponse.json(
        { error: `Message must be ${MAX_MESSAGE_LENGTH} characters or less` },
        { status: 400 }
      );
    }
    const trimmedHistory = history.slice(-MAX_TURNS);
    if (looksLikeAbuse(lastMessage)) {
      return NextResponse.json(
        { error: 'Message was rejected. Please ask a normal question about the site or zombies.' },
        { status: 400 }
      );
    }

    if (isOffTopic(lastMessage)) {
      return NextResponse.json({
        reply: "I can only help with questions about CoD Zombies Tracker and zombies content. Try asking about maps, leaderboards, rules, or easter egg guides!",
        tokensRemaining: remaining,
        wasUnknown: false,
      });
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'Chatbot is not configured' }, { status: 503 });
    }

    const openai = new OpenAI({ apiKey });
    const context = await buildChatbotContext({
      userMessage: lastMessage,
      openai,
    });
    const systemContent = `${systemPromptPrefix}\n\n---\nCONTEXT:\n${context}`;
    const chatMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemContent },
      ...trimmedHistory.map((m: { role: string; content: string }) => ({
        role: m.role as 'user' | 'assistant' | 'system',
        content: m.content,
      })),
    ];
    if (history.length === 0 || trimmedHistory[trimmedHistory.length - 1]?.role !== 'user') {
      chatMessages.push({ role: 'user', content: lastMessage });
    }
    const completion = await openai.chat.completions.create({
      model: OPENAI_MODEL,
      messages: chatMessages,
      max_tokens: MAX_RESPONSE_TOKENS,
      temperature: 0.2,
    });

    let reply = completion.choices[0]?.message?.content?.trim() ?? 'I could not generate a response. Please try again.';
    reply = sanitizeReplyLinks(reply);
    let wasUnknown = false;
    if (reply.includes(UNKNOWN_MARKER)) {
      wasUnknown = true;
      const afterMarker = reply.replace(UNKNOWN_MARKER, '').trim();
      const hasClearNo = /don't have|don't know|do not have|do not know|don\'t have|haven\'t got/i.test(afterMarker.slice(0, 120));
      const hasJokeLabel = /complete nonsense joke|nonsense joke|as a joke/i.test(afterMarker);
      const hasContent = afterMarker.length > 30 && hasClearNo;
      const usedJokes = getUsedJokeFallbacksInHistory(history);
      reply = hasContent && (hasJokeLabel || afterMarker.includes('\n\n'))
        ? afterMarker
        : formatUnknownReply(pickUnknownFallback(usedJokes));
      await prisma.chatbotUnansweredQuestion.create({
        data: { userId, question: lastMessage },
      });
    }

    const { consumed, remaining: newRemaining } = await consumeChatbotToken(userId);
    if (!consumed) {
      return NextResponse.json(
        { error: 'No chatbot uses left. Tokens refill over time.' },
        { status: 429 }
      );
    }
    return NextResponse.json({ reply, tokensRemaining: newRemaining, wasUnknown });
  } catch (err) {
    console.error('Chatbot API error:', err);
    return NextResponse.json(
      { error: 'Something went wrong. Please try again later.' },
      { status: 503 }
    );
  }
}
