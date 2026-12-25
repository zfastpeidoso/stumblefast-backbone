# SGPast Backbone — servidor de torneios

Servidor **sem dependências** (só Node ≥ 18, nada de `npm install`) + painel web em **Lilita One**.

```bash
ADMIN_KEY=minhasenha node server.js      # abre http://localhost:5000
```

| Variável    | Padrão        | Para quê                                                  |
|-------------|---------------|-----------------------------------------------------------|
| `PORT`      | `5000`        | Porta (o Render define sozinho)                           |
| `GAME_ID`   | `paststumble` | Rotas do jogo rejeitam `gameId` diferente                 |
| `ADMIN_KEY` | *(vazio)*     | Senha do painel. **Sem ela o painel fica aberto a todos** |
| `DATA_DIR`  | `./data`      | Onde fica o `tournaments.json`                            |

## Rotas que o jogo usa (`/api/v1/...`)

| Rota | Retorno |
|------|---------|
| `GET ping` | `{ok:true}` |
| `GET tournamentGetList` | formato do `SGPastBackboneTournamentApi` (`id,name,description,max_players,starts_at,status,entry_fee,theme_*,banner_url`) |
| `GET tournamentGetData?tournamentId=` | um torneio, mesmo formato |
| `GET sgpast/tournaments` | **DTO completo** do `SGPastConverter` (`tournamentName, imageUrl, iconUrl, themeColor, status, time, phases[], prizePool{}`…) |
| `GET sgpast/tournament?tournamentId=` | um DTO |
| `POST tournamentSignup` | inscreve (identifica o jogador pelo header/campo `accessToken`); idempotente, respeita lotação e status |
| `POST tournamentGetScores`, `tournamentGetMatches`, `tournamentGetMatchesByIds` | stubs (listas vazias) |

Erros seguem o padrão do cliente: HTTP ≥ 400 com `{code, message}`. Toda resposta sai com
`Content-Type: application/json` (o `BackboneHttpClient` lança exceção se faltar).

**Status** (`TournamentStatus`): 0 NotStarted · 1 InvitationOpen · 2 InvitationClose · 3 Finished · 4 Canceled · 5 Running.
Com *status automático* ligado o servidor calcula pelo horário (antes = aberto, durante = em andamento, depois = finalizado);
`Cancelado` é sempre manual. O fim é o campo "Fim" ou, se vazio, início + soma dos rounds.

## Painel (`/`)
Lista com banner, ícone, nome, texto, status, contagem regressiva, vagas, entrada, prêmios, patrocinador e cores;
busca, filtros por status, criar/editar/duplicar/excluir, zerar inscritos, editor de fases/rounds/prêmios e botão **JSON**
mostrando exatamente o que o jogo recebe. Tema claro/escuro.

## Lado do Unity
`unity/SGPastTournamentSync.cs` baixa `/api/v1/sgpast/tournaments`, passa pelo seu `SGPastConverter.FromDto` e chama
`RegisterInBackbone`. Como o servidor já manda `time` (unix), a gambiarra do `PlayerPrefs` com `AddMinutes(15)` no conversor
deixa de ser necessária. Requer `Newtonsoft.Json` (o seu `prizePool` como `Dictionary` já pressupõe isso).

## Deploy no Render
Build command: *(vazio)* · Start command: `node server.js` · defina `ADMIN_KEY`.
⚠ O disco do plano grátis é **efêmero**: a cada reinício/deploy o `tournaments.json` volta ao seed. Para persistir,
anexe um *Disk* e aponte `DATA_DIR` para ele (ou migre o banco para Postgres/Mongo).
