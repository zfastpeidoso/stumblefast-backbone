// Entrega o prêmio (tag colorida no fim do nome) na lista VIP do GitHub quando um torneio termina.
import { Tournament } from "./Tournament";
import { TournamentStatus } from "./Config";

interface Part { text: string; color: string; sup?: boolean }
interface Vip { names: string[]; parts: Part[] }

const Clean = (N: string) => String(N).replace(/<[^>]*>/g, "").replace(/\[[^\]]*\]/g, "").trim();

async function AddTag(Nicks: string[], Tag: Part) {
  const Repo = (process.env.VIP_REPO || "").trim();
  const Token = (process.env.GITHUB_TOKEN || "").trim();
  if (!Repo || !Token) throw new Error("Configure VIP_REPO e GITHUB_TOKEN no Render.");
  const Branch = process.env.VIP_BRANCH || "main";
  const File = (process.env.VIP_PATH || "vip.json").split("/").map(encodeURIComponent).join("/");
  const Url = `https://api.github.com/repos/${Repo}/contents/${File}`;
  const Headers = { Authorization: `Bearer ${Token}`, Accept: "application/vnd.github+json", "User-Agent": "torneios" };

  // Se o arquivo mudar entre ler e salvar, o próximo ciclo tenta de novo.
  const Read = await fetch(`${Url}?ref=${encodeURIComponent(Branch)}`, { headers: Headers });
  if (!Read.ok) throw new Error(`GitHub: não li a lista VIP (${Read.status})`);
  const Info = (await Read.json()) as { sha: string; content: string };
  const Data = JSON.parse(Buffer.from(Info.content, "base64").toString("utf8"));
  const Vips: Vip[] = (Data.vips ||= []);

  for (const Nick of Nicks) {
    const Plain = Nick.replace(/<[^>]*>/g, "").trim();
    const Keys = [Plain.toLowerCase(), Clean(Nick).toLowerCase()].filter(Boolean);
    let Entry = Vips.find((V) => V.names.some((N) => Keys.includes(N)));
    if (!Entry) {
      const Name = Clean(Nick) || Plain;
      Entry = { names: [Name.toLowerCase()], parts: [{ text: Name, color: "#FFFFFF" }] };
      Vips.push(Entry);
    }
    Entry.parts.push({ ...Tag });
  }

  const Save = await fetch(Url, {
    method: "PUT",
    headers: { ...Headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: `Prêmio de torneio: ${Tag.text} para ${Nicks.length} jogador(es)`,
      content: Buffer.from(JSON.stringify(Data, null, 2) + "\n").toString("base64"),
      sha: Info.sha,
      branch: Branch,
    }),
  });
  if (!Save.ok) throw new Error(`GitHub: não salvei a lista VIP (${Save.status})`);
}

let Busy = false;

export function StartPrizeLoop() {
  setInterval(async () => {
    if (Busy) return;
    Busy = true;
    try {
      const Pending = await Tournament.find({
        Status: TournamentStatus.Finished,
        PrizeDelivered: { $ne: true },
        "PrizeTag.Text": { $nin: [null, ""] },
        "Winners.0": { $exists: true },
      }).limit(5);

      for (const Tour of Pending) {
        const Tag = Tour.PrizeTag!;
        await AddTag((Tour.Winners ?? []).map((W) => W.nick), {
          text: Tag.Text,
          color: Tag.Color,
          ...(Tag.Small && { sup: true }),
        });
        await Tournament.updateOne({ _id: Tour._id }, { $set: { PrizeDelivered: true } });
      }
    } catch (Err) {
      console.error("prize error:", (Err as Error).message);
    } finally {
      Busy = false;
    }
  }, 15000);
}
