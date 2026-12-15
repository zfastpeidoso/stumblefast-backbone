import mongoose from "mongoose";
import { createHash } from "crypto";
import { Tournament } from "./Tournament";
import { Scenes } from "./Config";

// Anúncio dos torneios no Discord por webhook (variável DISCORD_WEBHOOK_URL).
// Envia o embed ao criar e edita a mesma mensagem quando vagas, status ou vencedor mudam.

const AdminAnnounce =
  mongoose.models.AdminAnnounce ||
  mongoose.model(
    "AdminAnnounce",
    new mongoose.Schema({ TournamentId: { type: String, unique: true }, MessageId: String, Hash: String, Done: Boolean })
  );

const STATUS: Record<number, string> = {
  0: "Não iniciado",
  1: "Aberto",
  2: "Fechado",
  3: "Finalizado",
  4: "Cancelado",
  5: "Rodando",
};

let LastError = "";
let LastOk = "";

// Guarda o último erro, sem deixar a URL do webhook aparecer.
function Fail(Text: string) {
  const Url = Webhook();
  LastError = `${new Date().toISOString()} ${Url ? Text.split(Url).join("<webhook>") : Text}`;
  console.error(`discord: ${LastError}`);
}

function Webhook(): string {
  return (process.env.DISCORD_WEBHOOK_URL || "").trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
}

function MapName(Id: string): string {
  return Object.entries(Scenes).find(([, V]) => V === Id)?.[0] || Id;
}

// Bolinha com a cor mais próxima da tag (o embed não pinta texto).
function Dot(Hex: string): string {
  const Dots: [string, number][] = [["🔴", 0xff0000], ["🟠", 0xff9900], ["🟡", 0xffff00], ["🟢", 0x00ff00], ["🔵", 0x0066ff], ["🟣", 0x8a2be2], ["⚪", 0xffffff], ["⚫", 0x000000]];
  const Rgb = (N: number) => [(N >> 16) & 255, (N >> 8) & 255, N & 255];
  const Target = Rgb(parseInt(Hex.replace("#", ""), 16) || 0);
  const Dist = (N: number) => Rgb(N).reduce((Sum, V, I) => Sum + (V - Target[I]) ** 2, 0);
  return Dots.sort((A, B) => Dist(A[1]) - Dist(B[1]))[0][0];
}

function Escape(Text: string): string {
  return Text.replace(/([\\*_~`|>\[\]])/g, "\\$1");
}

function Progress(Now: number, Max: number): string {
  const Filled = Math.max(0, Math.min(10, Math.floor((Now / Math.max(1, Max)) * 10)));
  return "🟩".repeat(Filled) + "⬛".repeat(10 - Filled);
}

function BuildBody(T: any) {
  const Start = Math.floor(new Date(T.StartTime).getTime() / 1000);
  const Winners = (T.Winners || []).map((W: any) => Escape(String(W.nick))).join(", ");
  const Phases: any[] = T.Phases || [];
  const Maps = [...new Set<string>(Phases.flatMap((P) => Array.from((P.Maps || []) as string[])))].map(MapName);
  const Format = Phases.map((P, I) =>
    P.IsPhase ? `**${I + 1}.** Fase • ${P.RoundCount} rodada(s)` : `**${I + 1}.** Bracket • ${P.MaxTeams} times`
  ).join("\n");
  const Disabled: number[] = Array.from(T.Properties?.DisabledEmotes || []);
  const EmoteRule = Disabled.includes(-2)
    ? "Só soco"
    : Disabled.includes(-1)
      ? "Sem especiais"
      : Disabled.length
        ? `${Disabled.length} bloqueado(s)`
        : "Todos liberados";

  const Fields = [
    { name: `👥 Vagas: ${T.CurrentInvites}/${T.MaxInvites}`, value: Progress(T.CurrentInvites, T.MaxInvites), inline: false },
    { name: "🌎 Região", value: String(T.Region || "-").toUpperCase(), inline: true },
    { name: "⚔️ Modo", value: T.PartySize > 1 ? `Times de ${T.PartySize}` : "Solo", inline: true },
    { name: "🎟️ Entrada", value: T.EntryFee > 0 ? String(T.EntryFee) : "Grátis", inline: true },
    { name: "📋 Formato", value: Format || "-", inline: true },
    { name: "💃 Emotes", value: EmoteRule, inline: true },
    { name: "🔒 Acesso", value: T.Properties?.IsInvitationOnly ? "Só convite" : "Aberto a todos", inline: true },
    { name: "🗺️ Mapas", value: (Maps.map((M) => `▸ ${M}`).join("\n") || "-").slice(0, 1024), inline: false },
  ];
  if (T.PrizeTag?.Text) {
    const Tag = Escape(String(T.PrizeTag.Text));
    Fields.push({ name: "🎁 Recompensa", value: `${Dot(String(T.PrizeTag.Color || "#FFFF00"))} Tag **${Tag}** no nome do vencedor`, inline: false });
  }
  if (Winners) Fields.push({ name: "🏆 Vencedor", value: Winners.slice(0, 1024), inline: false });

  const Embed: any = {
    author: { name: (STATUS[T.Status] || "Encerrado").toUpperCase() },
    title: `🏆 ${Escape(String(T.TournamentName))}`.slice(0, 256),
    description: `⏰ Começa <t:${Start}:F> (<t:${Start}:R>)\n━━━━━━━━━━━━━━━━━━`,
    color: parseInt(String(T.TournamentColor || "#daef20").replace("#", ""), 16) || 0,
    fields: Fields,
    footer: { text: `Stumble Fast • id ${T.TournamentId}` },
  };
  if (/^https?:\/\//i.test(T.TournamentImage || "")) Embed.thumbnail = { url: T.TournamentImage };

  return JSON.stringify({ embeds: [Embed], allowed_mentions: { parse: [] } });
}

function HashOf(Body: string): string {
  return createHash("sha256").update(Body).digest("hex");
}

async function Send(Method: string, Url: string, Body?: string) {
  const Res = await fetch(Url, { method: Method, headers: { "Content-Type": "application/json" }, body: Body });
  if (!Res.ok) Fail(`${Method} falhou: ${Res.status} ${await Res.text()}`);
  else LastOk = `${new Date().toISOString()} ${Method}`;
  return Res;
}

export async function Announce(TournamentId: string) {
  try {
    const Url = Webhook();
    if (!Url) return Fail("DISCORD_WEBHOOK_URL não está configurado.");

    const T = await Tournament.findOne({ TournamentId }).lean();
    if (!T) return Fail(`torneio ${TournamentId} não encontrado no banco.`);

    const Body = BuildBody(T);
    const Res = await Send("POST", `${Url}?wait=true`, Body);
    if (!Res.ok) return;

    const Message = (await Res.json()) as { id: string };
    await AdminAnnounce.create({ TournamentId, MessageId: Message.id, Hash: HashOf(Body), Done: false });
    console.log(`discord: torneio ${TournamentId} anunciado.`);
  } catch (Err) {
    Fail(`erro ao anunciar: ${String(Err)}`);
  }
}

// Não posta nada: só confere a configuração e se o webhook existe.
export async function Diagnose() {
  const Url = Webhook();
  let Test = "não testado";
  if (Url) {
    try {
      const Res = await fetch(Url);
      const Data: any = await Res.json().catch(() => ({}));
      Test = Res.ok ? `webhook válido, canal ${Data.channel_id}` : `webhook recusado: ${Res.status}`;
    } catch (Err) {
      Test = `falha ao acessar o webhook: ${String(Err).split(Url).join("<webhook>")}`;
    }
  }
  return {
    codigoNovo: true,
    variavelConfigurada: Boolean(Url),
    teste: Test,
    anunciados: await AdminAnnounce.countDocuments(),
    ultimoSucesso: LastOk || "nenhum desde que o servidor ligou",
    ultimoErro: LastError || "nenhum desde que o servidor ligou",
  };
}

let Busy = false;

async function Sync() {
  const Url = Webhook();
  if (!Url || Busy || mongoose.connection.readyState !== 1) return;
  Busy = true;
  try {
    for (const A of await AdminAnnounce.find({ Done: false })) {
      const MessageUrl = `${Url}/messages/${A.MessageId}`;
      const T: any = await Tournament.findOne({ TournamentId: A.TournamentId }).lean();

      // Torneio apagado: apaga o anúncio também.
      if (!T) {
        const Res = await Send("DELETE", MessageUrl);
        if (Res.ok || Res.status === 404) await A.deleteOne();
        continue;
      }

      const Body = BuildBody(T);
      const Hash = HashOf(Body);
      if (Hash !== A.Hash) {
        const Res = await Send("PATCH", MessageUrl, Body);
        if (Res.status === 404) A.Done = true;
        else if (!Res.ok) continue;
        else A.Hash = Hash;
      }
      if (T.Status === 3 || T.Status === 4) A.Done = true;
      await A.save();
    }
  } catch (Err) {
    Fail(`erro ao atualizar: ${String(Err)}`);
  } finally {
    Busy = false;
  }
}

setInterval(Sync, 30_000);
