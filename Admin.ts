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

// Converte um nome ("Punch") ou número ("8") em id de emote; qualquer outra coisa vira null.
function EmoteId(Name: string): number | null {
  const Trimmed = Name.trim();
  if (!Trimmed) return null;
  if (/^-?\d+$/.test(Trimmed)) return parseInt(Trimmed, 10);
  const Table: any = Emotes;
  if (typeof Table[Trimmed] === "number") return Table[Trimmed];
  const Lower = Trimmed.toLowerCase();
  if (Array.isArray(Table)) {
    const I = Table.findIndex((N: unknown) => typeof N === "string" && N.toLowerCase() === Lower);
    return I >= 0 ? I : null;
  }
  const Key = Object.keys(Table).find((K) => K.toLowerCase() === Lower && typeof Table[K] === "number");
  return Key !== undefined ? Table[Key] : null;
}

// Aceita "Punch, Kick, 8" ou uma lista; só devolve números inteiros (o banco rejeita o resto).
function ParseEmotes(Input: unknown): number[] {
  const Items: unknown[] = Array.isArray(Input) ? Input : String(Input ?? "").split(",");
  return Items
    .map((I) => (typeof I === "number" ? I : EmoteId(String(I))))
    .filter((Id): Id is number => Id !== null && Number.isInteger(Id));
}

App.get("/", (_Req, Res) => {
  Res.type("html").send(PAGE);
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

// Avisos do Discord: configure DISCORD_TOURNAMENT_WEBHOOK apenas nas variáveis do Render.
// A URL secreta nunca é enviada ao navegador nem gravada no banco.
const DiscordNotice =
  mongoose.models.DiscordTournamentNotice ||
  mongoose.model("DiscordTournamentNotice", new mongoose.Schema({
    TournamentId: { type: String, unique: true, index: true },
    MessageId: String,
    MapNames: [String],
    AllowedEmotes: String,
    LastHash: String,
    Done: { type: Boolean, default: false },
  }, { timestamps: true }));

const PingRoleId = "1567328258167677089";
const WebhookPattern = /^https:\/\/(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;

// Aceita a URL mesmo com aspas, barra no final ou ?wait=true colados por engano no Render.
function GetWebhook(): string | null {
  const Url = String(process.env.DISCORD_TOURNAMENT_WEBHOOK || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .split("?")[0]
    .replace(/\/+$/, "");
  return WebhookPattern.test(Url) ? Url : null;
}

const Sleep = (Ms: number) => new Promise((Resolve) => setTimeout(Resolve, Ms));

const SpecialEmoteIds = [8, 124, 13, 123, 9, 85, 55, 122, 155, 156, 174, 217, 218, 234, 239, 240, 254];

function AllowedSpecialEmotes(Preset: string, Disabled: number[]): string {
  if (Preset === "-1") return "nenhum emote especial";
  if (Preset === "-2") return "só soco (punch only)";
  const Allowed = SpecialEmoteIds.filter((Id) => {
    if (Preset === "banana") return Id === 55 || Id === 122;
    return !Disabled.includes(Id);
  });
  return Allowed.length
    ? Allowed.map((Id) => String((Emotes as any)[Id] || Id)).join(", ").slice(0, 1000)
    : "nenhum emote especial";
}

// Evita que um nick com * _ ~ ` | > quebre a formatação do embed.
const Plain = (S: string) => S.replace(/([\\*_~`|>])/g, "\\$1");

function DiscordEmbed(T: any, Notice: any) {
  const Start = new Date(T.StartTime);
  const Unix = Math.floor(Start.getTime() / 1000);
  const Canceled = T.Status === TournamentStatus.Canceled;
  const Finished = T.Status === TournamentStatus.Finished;

  const WinnerNames = (T.Winners || [])
    .map((W: any) => String(W?.nick || "").trim())
    .filter(Boolean)
    .map(Plain);
  const Winner = WinnerNames.length
    ? WinnerNames.join(", ")
    : Canceled ? "torneio cancelado" : Finished ? "sem vencedor" : "a definir";

  const ColorText = String(T.TournamentColor || "#5865F2").replace("#", "");
  const Color = /^[0-9A-Fa-f]{6}$/.test(ColorText) ? parseInt(ColorText, 16) : 0x5865F2;

  const Maps = (Notice.MapNames || []).map((M: any) => String(M).trim()).filter(Boolean);

  const Embed: any = {
    title: String(T.TournamentName || "torneio").slice(0, 256),
    color: Canceled ? 0x747F8D : Color,
    fields: [
      { name: "vagas", value: `${Number(T.CurrentInvites || 0)}/${Number(T.MaxInvites || 0)}`, inline: true },
      { name: "mapa(s)", value: Plain(Maps.join(", ")).slice(0, 1024) || "Block Dash", inline: true },
      // <t:...> o Discord mostra na hora local de cada pessoa (e :R vira "em 20 minutos").
      { name: "horário", value: Number.isNaN(Unix) ? "não informado" : `<t:${Unix}:F>\n<t:${Unix}:R>`, inline: true },
      { name: "emotes permitidos", value: String(Notice.AllowedEmotes || "não informado").slice(0, 1024), inline: false },
      { name: "vencedor", value: Winner.slice(0, 1024), inline: false },
    ],
    footer: { text: `stumble fast tournaments • id ${T.TournamentId}` },
  };

  // O Discord recusa o embed inteiro se a imagem não for uma URL http(s) válida.
  const Image = String(T.TournamentImage || "").trim();
  if (/^https?:\/\/\S+$/i.test(Image) && Image.length <= 2048) Embed.image = { url: Image };
  return Embed;
}

// Mesmo corpo no envio e na edição: o ping do cargo agora sai junto com a primeira mensagem.
function NoticeBody(T: any, Notice: any) {
  return {
    content: `<@&${PingRoleId}>`,
    embeds: [DiscordEmbed(T, Notice)],
    allowed_mentions: { parse: [], roles: [PingRoleId] },
  };
}

const BodyHash = (Body: unknown) => createHash("sha1").update(JSON.stringify(Body)).digest("hex");

// Retorna false só quando o Discord pediu para esperar (429), para o ciclo parar e tentar de novo depois.
async function UpdateDiscordNotice(TournamentId: string): Promise<boolean> {
  const Webhook = GetWebhook();
  if (!Webhook) return true;
  const Notice: any = await DiscordNotice.findOne({ TournamentId });
  if (!Notice?.MessageId || Notice.Done) return true;
  const Url = `${Webhook}/messages/${Notice.MessageId}`;

  const T: any = await Tournament.findOne({ TournamentId });
  if (!T) {
    // Torneio apagado: tira o aviso antigo do canal e para de sincronizar.
    await fetch(Url, { method: "DELETE" }).catch(() => {});
    Notice.Done = true;
    await Notice.save();
    return true;
  }

  const Body = NoticeBody(T, Notice);
  const Hash = BodyHash(Body);

  // Só edita quando algo mudou, para não estourar o limite do webhook.
  if (Notice.LastHash !== Hash) {
    const Result = await fetch(Url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Body),
    });
    if (Result.status === 429) return false;
    if (Result.status === 404) {
      Notice.Done = true; // mensagem apagada no Discord
      await Notice.save();
      return true;
    }
    if (!Result.ok) {
      console.error("discord tournament update error:", Result.status, await Result.text());
      return true;
    }
    Notice.LastHash = Hash;
    await Sleep(600);
  }

  if (T.Status === TournamentStatus.Finished || T.Status === TournamentStatus.Canceled) Notice.Done = true;
  if (Notice.isModified()) await Notice.save();
  return true;
}

async function CreateDiscordNotice(TournamentId: string, MapNames: string[], AllowedEmotes: string) {
  const Webhook = GetWebhook();
  if (!Webhook) {
    console.warn("DISCORD_TOURNAMENT_WEBHOOK ausente ou inválido: aviso do torneio não enviado.");
    return;
  }
  try {
    const T: any = await Tournament.findOne({ TournamentId });
    if (!T) return;
    const Notice: any = await DiscordNotice.findOneAndUpdate(
      { TournamentId },
      { $set: { MapNames, AllowedEmotes, Done: false } },
      { upsert: true, new: true }
    );
    const Body = NoticeBody(T, Notice);
    const Result = await fetch(`${Webhook}?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Body),
    });
    if (!Result.ok) {
      console.error("discord tournament create error:", Result.status, await Result.text());
      return;
    }
    const Message = await Result.json() as any;
    if (Message?.id) {
      Notice.MessageId = String(Message.id);
      Notice.LastHash = BodyHash(Body);
      await Notice.save();
    }
  } catch (Err) {
    console.error("discord tournament notice error:", Err);
  }
}

// Atualiza vagas e vencedor no mesmo embed, sem criar mensagens repetidas.
// Torneios encerrados/apagados saem da fila (Done), então o limite de 100 não trava os novos.
let DiscordSyncBusy = false;
setInterval(async () => {
  if (DiscordSyncBusy || !GetWebhook()) return;
  DiscordSyncBusy = true;
  try {
    const Notices: any[] = await DiscordNotice
      .find({ MessageId: { $exists: true, $ne: "" }, Done: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(100);
    for (const Notice of Notices) {
      if (!(await UpdateDiscordNotice(String(Notice.TournamentId)))) break;
    }
  } catch (Err) {
    console.error("discord tournament sync error:", Err);
  } finally {
    DiscordSyncBusy = false;
  }
}, 30000);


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
      const RoundCount = Bracket ? Math.max(1, Math.ceil(Math.log2(Teams))) : ToInt(Input[I]?.rounds, 0);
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
      DisabledEmotes = ParseEmotes(B.disabledEmotes);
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

    const EmoteSummary = AllowedSpecialEmotes(Preset, DisabledEmotes);
    await CreateDiscordNotice(Id, MapsInput.length ? MapsInput : ["Block Dash"], EmoteSummary);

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

    await UpdateDiscordNotice(Id);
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
