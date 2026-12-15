import { Router, Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { createHash, timingSafeEqual } from "crypto";
import { rateLimit } from "express-rate-limit";
import { Tournament } from "./Tournament";
import { BackboneUser } from "./BackboneUser";
import { Match } from "./Matches";
import { TournamentMatchStatus, TournamentStatus } from "./Config";
import { GetAllPartyMembers } from "./Phase";
import { CreateTournament } from "./Database";
import { Emotes, Scenes, Regions } from "./Config";
import { GeneratePrizepoolId } from "./Extensions";

// Página de administração: criar, listar e apagar torneios (substitui o antigo bot).
// Fica em /admin e só aceita pedidos com o header x-admin-token igual ao ADMIN_TOKEN do .env.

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

async function Announce(TournamentId: string) {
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
async function Diagnose() {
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

const App = Router();

const Limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { message: "Muitas tentativas erradas. Tente de novo em 15 minutos." },
});

function Hash(Value: string): Buffer {
  return createHash("sha256").update(Value).digest();
}

function Auth(Req: Request, Res: Response, Next: NextFunction) {
  const Clean = (V: string) => V.trim().replace(/^["']|["']$/g, "");
  const Expected = Clean(process.env.ADMIN_TOKEN || "");
  if (!Expected) {
    return Res.status(503).json({ message: "ADMIN_TOKEN não está configurado no servidor." });
  }
  const Given = Clean(String(Req.headers["x-admin-token"] || ""));
  if (!timingSafeEqual(Hash(Given), Hash(Expected))) {
    return Res.status(401).json({ message: "Token errado." });
  }
  Next();
}

function ToInt(Value: unknown, Default: number): number {
  const N = Number(Value);
  return Number.isFinite(N) ? Math.floor(N) : Default;
}

function ParseEmotes(Input: string): number[] {
  return Input.split(",")
    .map((E) => {
      const Trimmed = E.trim();
      const Id = Emotes[Trimmed as keyof typeof Emotes];
      if (Id !== undefined) return Id as number;
      const Parsed = parseInt(Trimmed);
      return isNaN(Parsed) ? null : Parsed;
    })
    .filter((Id): Id is number => Id !== null);
}

App.get("/", (_Req, Res) => {
  Res.type("html").send(PAGE);
});

App.get("/discord", Limiter, async (_Req, Res) => {
  try {
    Res.json(await Diagnose());
  } catch (Err) {
    console.error("admin discord error:", Err);
    Res.status(500).json({ message: "Erro no diagnóstico." });
  }
});

App.get("/options", (_Req, Res) => {
  Res.json({
    regions: Object.keys(Regions).map((name) => ({ name, value: Regions[name as keyof typeof Regions] })),
    maps: Object.keys(Scenes),
  });
});

// Imagens dos torneios: ficam no MongoDB porque o disco do Render é apagado a cada deploy.
const AdminImage =
  mongoose.models.AdminImage ||
  mongoose.model("AdminImage", new mongoose.Schema({ Type: String, Data: Buffer }));

App.post("/upload", Limiter, Auth, async (Req: Request, Res: Response) => {
  try {
    const M = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(String((Req.body || {}).data || ""));
    if (!M) return Res.status(400).json({ message: "Imagem inválida (use PNG ou JPG)." });
    const Saved = await AdminImage.create({ Type: M[1], Data: Buffer.from(M[2], "base64") });
    const Proto = String(Req.headers["x-forwarded-proto"] || Req.protocol).split(",")[0];
    const Ext = M[1] === "image/png" ? "png" : "jpg";
    Res.json({ url: `${Proto}://${Req.get("host")}/admin/img/${Saved._id}.${Ext}` });
  } catch (Err) {
    console.error("admin upload error:", Err);
    Res.status(500).json({ message: "Erro ao enviar imagem: " + (Err as Error).message });
  }
});

// Sem token: o jogo precisa baixar a imagem.
App.get("/img/:file", async (Req: Request, Res: Response) => {
  try {
    const Img: any = await AdminImage.findById(String(Req.params.file).split(".")[0]);
    if (!Img) return Res.status(404).end();
    Res.type(Img.Type).set("Cache-Control", "public, max-age=31536000").send(Img.Data);
  } catch {
    Res.status(404).end();
  }
});

App.post("/create", Limiter, Auth, async (Req: Request, Res: Response) => {
  try {
    const B = Req.body || {};

    const Name = String(B.name || "").trim();
    if (!Name) return Res.status(400).json({ message: "Falta o nome do torneio." });

    const Max = ToInt(B.players, 0);
    if (Max < 2) return Res.status(400).json({ message: "Vagas precisa ser 2 ou mais." });

    const StartMinutes = ToInt(B.start, -1);
    if (StartMinutes < 0) return Res.status(400).json({ message: "Minutos para começar inválido." });

    const Region = String(B.region || "");
    if (!Object.values(Regions).includes(Region as Regions)) {
      return Res.status(400).json({ message: "Região inválida." });
    }

    const Party = Math.max(1, ToInt(B.party, 2));
    const Fee = Math.max(0, ToInt(B.fee, 0));
    const MaxTeams = Math.max(1, ToInt(B.maxTeams, 200));

    // Fases na ordem enviada; o bracket só pode ser a última.
    const Input: any[] = Array.isArray(B.phases)
      ? B.phases.slice(0, 6)
      : [{ type: B.type === "bracket" ? "bracket" : "phase", rounds: B.rounds }];
    if (!Input.length) return Res.status(400).json({ message: "Adicione uma fase ou um bracket." });
    let Teams = Math.min(MaxTeams, Math.ceil(Max / Party));
    const Stages: { PhaseType: number; IsPhase: boolean; RoundCount: number; MaxTeams: number }[] = [];
    for (let I = 0; I < Input.length; I++) {
      const Bracket = Input[I]?.type === "bracket";
      if (Bracket && I !== Input.length - 1) return Res.status(400).json({ message: "O bracket precisa ser o último." });
      if (I > 0) {
        const Next = ToInt(Input[I]?.teams, 0);
        if (Next < 2 || Next > Teams) {
          return Res.status(400).json({ message: `Etapa ${I + 1}: times precisa ser de 2 até ${Teams}.` });
        }
        Teams = Next;
      }
      // Bracket: o automático é log2(times); o admin pode pedir menos rodadas (nunca mais que o automático).
      const AutoRounds = Math.max(1, Math.ceil(Math.log2(Teams)));
      const WantedRounds = ToInt(Input[I]?.rounds, 0);
      const RoundCount = Bracket
        ? WantedRounds >= 1
          ? Math.min(WantedRounds, AutoRounds)
          : AutoRounds
        : WantedRounds;
      if (RoundCount < 1) return Res.status(400).json({ message: `Etapa ${I + 1}: rodadas precisa ser 1 ou mais.` });
      Stages.push({ PhaseType: Bracket ? 2 : 3, IsPhase: !Bracket, RoundCount, MaxTeams: Teams });
    }
    const Rounds = Math.max(...Stages.map((S) => S.RoundCount));

    const Color = String(B.color || "#daef20");
    if (!/^#[0-9a-fA-F]{6}$/.test(Color)) return Res.status(400).json({ message: "Cor inválida (use #RRGGBB)." });

    const MapsInput: string[] = Array.isArray(B.maps) ? B.maps.map((M: unknown) => String(M)) : [];
    const Maps = (MapsInput.length ? MapsInput : ["Block Dash"])
      .map((M) => M.trim())
      .filter(Boolean)
      .map((M) => Scenes[M as keyof typeof Scenes] || M);

    let DisabledEmotes: number[] = [];
    const Preset = String(B.emotePreset || "");
    if (Preset === "-1" || Preset === "-2") {
      DisabledEmotes = [parseInt(Preset)];
    } else if (B.disabledEmotes) {
      DisabledEmotes = ParseEmotes(String(B.disabledEmotes));
    }

    const PrizeText = String(B.prizeText || "").replace(/[<>]/g, "").trim().slice(0, 16);
    const PrizeColor = String(B.prizeColor || "#FFFF00").toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(PrizeColor)) return Res.status(400).json({ message: "Cor do prêmio inválida." });

    const Id = Date.now().toString();
    const StartTime = new Date(Date.now() + StartMinutes * 60000);

    await CreateTournament({
      CurrentInvites: 0,
      MaxInvites: Max,
      TournamentId: Id,
      TournamentName: Name,
      TournamentImage: String(B.image || ""),
      TournamentColor: Color,
      StartTime,
      SignupStart: new Date(),
      EntryFee: Fee,
      PrizepoolId: GeneratePrizepoolId().toString(),
      PartySize: Party,
      Status: 1,
      TournamentType: 1,
      Phases: Stages.map((S) => ({ ...S, GroupCount: 1, Maps })),
      Region,
      RoundCount: Rounds,
      CurrentPhaseId: 0,
      MinPlayersPerMatch: 2,
      MaxPlayersPerMatch: 2,
      Properties: {
        IsInvitationOnly: Boolean(B.invite),
        InvitedIds: [],
        DisabledEmotes,
        AdminIds: [],
        StreamURL: "",
      },
    });

    if (PrizeText) {
      await Tournament.updateOne(
        { TournamentId: Id },
        { $set: { PrizeTag: { Text: PrizeText, Color: PrizeColor, Small: Boolean(B.prizeSmall) } } }
      );
    }

    void Announce(Id);

    Res.json({ ok: true, id: Id, name: Name });
  } catch (Err) {
    console.error("admin create error:", Err);
    Res.status(500).json({ message: "Erro ao criar: " + (Err as Error).message });
  }
});

App.post("/list", Limiter, Auth, async (_Req: Request, Res: Response) => {
  try {
    const Tours = await Tournament.find({}).sort({ StartTime: -1 }).limit(30);
    Res.json({
      tournaments: Tours.map((T) => ({
        id: T.TournamentId,
        name: T.TournamentName,
        status: T.Status,
        startTime: T.StartTime,
        players: `${T.CurrentInvites}/${T.MaxInvites}`,
        region: T.Region,
        winners: (T.Winners || []).map((W) => W.nick),
        prize: T.PrizeTag?.Text || "",
        prizeDelivered: Boolean(T.PrizeDelivered),
      })),
    });
  } catch (Err) {
    console.error("admin list error:", Err);
    Res.status(500).json({ message: "Erro ao listar: " + (Err as Error).message });
  }
});

App.post("/players", Limiter, Auth, async (Req: Request, Res: Response) => {
  try {
    const Id = String((Req.body || {}).id || "");
    if (!/^\d+$/.test(Id)) return Res.status(400).json({ message: "Id inválido." });
    const Users = await BackboneUser.find({ [`Tournaments.${Id}.SignedUp`]: true })
      .select("UserId Username")
      .lean();
    Res.json({ players: Users.map((U) => ({ userId: U.UserId, nick: U.Username })) });
  } catch (Err) {
    console.error("admin players error:", Err);
    Res.status(500).json({ message: "Erro ao buscar jogadores: " + (Err as Error).message });
  }
});

// Encerra o torneio na hora com o vencedor escolhido (o time inteiro vence junto).
App.post("/winner", Limiter, Auth, async (Req: Request, Res: Response) => {
  try {
    const Id = String((Req.body || {}).id || "");
    const UserId = String((Req.body || {}).userId || "");
    if (!/^\d+$/.test(Id) || !UserId) return Res.status(400).json({ message: "Falta o torneio ou o jogador." });

    const Key = `Tournaments.${Id}`;
    const Signed = await BackboneUser.exists({ UserId, [`${Key}.SignedUp`]: true });
    if (!Signed) return Res.status(404).json({ message: "Esse jogador não está inscrito no torneio." });

    const Ids = Array.from(await GetAllPartyMembers(UserId, Id));
    const Users = await BackboneUser.find({ UserId: { $in: Ids } }).select("UserId Username").lean();
    const Winners = Users.map((U) => ({ nick: U.Username, userId: U.UserId }));

    const Updated = await Tournament.updateOne(
      { TournamentId: Id, Status: { $nin: [TournamentStatus.Finished, TournamentStatus.Canceled] } },
      { $set: { Winners, ForcedWinner: true, Status: TournamentStatus.Finished } }
    );
    if (Updated.matchedCount === 0) {
      return Res.status(409).json({ message: "Torneio não encontrado ou já encerrado." });
    }

    // Fecha as partidas em aberto. O deadline novo mantém o torneio visível por uns 45 min.
    await Match.updateMany({ tournamentid: Id }, { $set: { status: TournamentMatchStatus.Closed, deadline: new Date() } });
    await BackboneUser.updateMany({ [Key]: { $exists: true } }, { $set: { [`${Key}.UserMatch`]: null, [`${Key}.FinalPlace`]: 2 } });
    await BackboneUser.updateMany({ UserId: { $in: Ids }, [Key]: { $exists: true } }, { $set: { [`${Key}.FinalPlace`]: 1 } });
    await BackboneUser.updateMany({ UserId: { $in: Ids } }, { $inc: { TournamentsWon: 1 } });

    Res.json({ ok: true, winners: Winners.map((W) => W.nick) });
  } catch (Err) {
    console.error("admin winner error:", Err);
    Res.status(500).json({ message: "Erro ao definir vencedor: " + (Err as Error).message });
  }
});

App.post("/delete", Limiter, Auth, async (Req: Request, Res: Response) => {
  try {
    const Id = String((Req.body || {}).id || "");
    if (!Id) return Res.status(400).json({ message: "Falta o id." });
    const Result = await Tournament.deleteOne({ TournamentId: Id });
    if (Result.deletedCount === 0) return Res.status(404).json({ message: "Torneio não encontrado." });
    Res.json({ ok: true });
  } catch (Err) {
    console.error("admin delete error:", Err);
    Res.status(500).json({ message: "Erro ao apagar: " + (Err as Error).message });
  }
});

const PAGE = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin de torneios</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #14161c; color: #eceef3; max-width: 560px; margin-inline: auto; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  h2 { font-size: 16px; margin: 24px 0 8px; }
  label { display: block; font-size: 13px; color: #aab0bf; margin: 10px 0 4px; }
  input, select, button { width: 100%; padding: 11px; font-size: 16px; border-radius: 8px; border: 1px solid #323744; background: #1d212b; color: #eceef3; }
  select[multiple] { height: 140px; }
  input[type=checkbox] { width: auto; margin-right: 8px; }
  .row { display: flex; gap: 8px; }
  .row > div { flex: 1; }
  button { background: #daef20; color: #111; font-weight: 700; border: 0; margin-top: 16px; }
  button.small { width: auto; margin: 0; padding: 6px 10px; font-size: 13px; background: #ff5d5d; color: #fff; }
  #msg { margin-top: 12px; padding: 10px; border-radius: 8px; display: none; }
  #msg.ok { display: block; background: #1f3a26; }
  #msg.err { display: block; background: #44222a; }
  .t { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 0; border-bottom: 1px solid #2a2f3b; font-size: 14px; }
  .t span { color: #aab0bf; font-size: 12px; display: block; }
  .hint { font-size: 12px; color: #8b92a3; }
</style>
</head>
<body>
<h1>Admin de torneios</h1>

<label for="token">Token de administrador (ADMIN_TOKEN)</label>
<input id="token" type="password" autocomplete="off" placeholder="cole o token aqui">

<form id="f">
  <h2>Criar torneio</h2>

  <label for="name">Nome</label>
  <input id="name" required maxlength="80">

  <div class="row">
    <div><label for="players">Vagas</label><input id="players" type="number" min="2" value="32" required></div>
    <div><label for="start">Começa em (min)</label><input id="start" type="number" min="0" value="30" required></div>
  </div>

  <div class="row">
    <div><label for="region">Região</label><select id="region"></select></div>
    <div>
      <label for="type">Tipo</label>
      <select id="type">
        <option value="roundrobin">roundrobin</option>
        <option value="bracket">bracket</option>
        <option value="arena">arena</option>
      </select>
    </div>
  </div>

  <div class="row">
    <div><label for="rounds">Rodadas</label><input id="rounds" type="number" min="1" value="3" required></div>
    <div><label for="party">Time (jogadores)</label><input id="party" type="number" min="1" value="1"></div>
    <div><label for="fee">Taxa</label><input id="fee" type="number" min="0" value="0"></div>
  </div>

  <label for="maps">Mapas (toque para marcar vários; vazio = Block Dash)</label>
  <select id="maps" multiple></select>

  <label for="emotepreset">Emotes</label>
  <select id="emotepreset">
    <option value="">Todos liberados</option>
    <option value="-2">Só soco (Punch Only)</option>
    <option value="-1">Sem emotes especiais</option>
  </select>

  <label for="disabledemotes">Emotes bloqueados (nomes separados por vírgula, opcional)</label>
  <input id="disabledemotes" placeholder="Punch, Kick">

  <label for="image">Imagem (link, opcional)</label>
  <input id="image" type="url" placeholder="https://...">

  <div class="row">
    <div><label for="color">Cor</label><input id="color" type="color" value="#daef20"></div>
    <div><label>&nbsp;</label><label style="margin:0;padding-top:12px"><input id="invite" type="checkbox">Só por convite</label></div>
  </div>

  <button type="submit">Criar torneio</button>
</form>

<div id="msg"></div>

<h2>Torneios (últimos 30)</h2>
<button type="button" id="reload" style="margin-top:0">Atualizar lista</button>
<div id="list"></div>

<script>
var $ = function (i) { return document.getElementById(i); };
var tk = $('token');
try { tk.value = sessionStorage.getItem('admtk') || ''; } catch (e) {}

function headers() {
  try { sessionStorage.setItem('admtk', tk.value); } catch (e) {}
  return { 'Content-Type': 'application/json', 'x-admin-token': tk.value };
}
function say(text, ok) {
  var m = $('msg');
  m.textContent = text;
  m.className = ok ? 'ok' : 'err';
}
function api(path, body) {
  return fetch('/admin/' + path, { method: 'POST', headers: headers(), body: JSON.stringify(body || {}) })
    .then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error(j.message || ('Erro ' + r.status));
        return j;
      });
    });
}

fetch('/admin/options').then(function (r) { return r.json(); }).then(function (o) {
  o.regions.forEach(function (x) {
    var op = document.createElement('option');
    op.value = x.value; op.textContent = x.name + ' (' + x.value + ')';
    $('region').appendChild(op);
  });
  o.maps.forEach(function (m) {
    var op = document.createElement('option');
    op.value = m; op.textContent = m;
    $('maps').appendChild(op);
  });
});

var STATUS = { 1: 'aberto', 2: 'fechado', 5: 'rodando' };

function load() {
  return api('list').then(function (j) {
    var box = $('list');
    box.textContent = '';
    if (!j.tournaments.length) { box.textContent = 'Nenhum torneio.'; return; }
    j.tournaments.forEach(function (t) {
      var row = document.createElement('div'); row.className = 't';
      var info = document.createElement('div');
      info.textContent = t.name + ' [' + (STATUS[t.status] || 'encerrado') + ']';
      var sub = document.createElement('span');
      sub.textContent = 'id ' + t.id + ' | ' + t.players + ' | ' + t.region + ' | ' + new Date(t.startTime).toLocaleString();
      info.appendChild(sub);
      var del = document.createElement('button');
      del.type = 'button'; del.className = 'small'; del.textContent = 'Apagar';
      del.onclick = function () {
        if (!confirm('Apagar "' + t.name + '"?')) return;
        api('delete', { id: t.id }).then(function () { say('Apagado.', true); load(); })
          .catch(function (er) { say(er.message, false); });
      };
      row.appendChild(info); row.appendChild(del);
      box.appendChild(row);
    });
  }).catch(function (er) { say(er.message, false); });
}

$('reload').onclick = load;

$('f').addEventListener('submit', function (e) {
  e.preventDefault();
  var maps = [].filter.call($('maps').options, function (o) { return o.selected; })
    .map(function (o) { return o.value; });
  api('create', {
    name: $('name').value, players: +$('players').value, start: +$('start').value,
    region: $('region').value, type: $('type').value, rounds: +$('rounds').value,
    party: +$('party').value, fee: +$('fee').value, maps: maps,
    emotePreset: $('emotepreset').value, disabledEmotes: $('disabledemotes').value,
    image: $('image').value, color: $('color').value, invite: $('invite').checked
  }).then(function (j) { say('Criado! ID: ' + j.id, true); load(); })
    .catch(function (er) { say(er.message, false); });
});
</script>
</body>
</html>`;

export default {
  App,
  DefaultAPI: "/admin",
};
