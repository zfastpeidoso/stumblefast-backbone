import { BackboneUser } from "./BackboneUser";
import { Tournament, TournamentInput } from "./Tournament";
import { v4 as uuidv4 } from "uuid";
import { msg } from "./Logger";
import { GenerateInviteId } from "./Extensions";

export async function CreateTournament(tournamentData: TournamentInput) {
  let signupStart = tournamentData.SignupStart ?? new Date(tournamentData.StartTime.getTime() - 60 * 60 * 1000);

  const tournament = new Tournament({
    ...tournamentData,
    SignupStart: signupStart,
  });

  const saved = await tournament.save();

  return saved;
}

async function GenerateUserId(): Promise<string> {
  const UsersCollection = BackboneUser.collection;

  let unique = false;
  let userId = "";

  while (!unique) {
    userId = Math.floor(10000 + Math.random() * 90000).toString();
    const exists = await UsersCollection.findOne({ UserId: userId });
    if (!exists) unique = true;
  }

  return userId;
}

export async function CreateSignedUpUser(Times: number, TournamentId: string) {
  const users = [];
  const DBTour = await Tournament.findOne({ TournamentId });

  if (!DBTour) {
    msg("Please provide a valid tournamentid :)");
    return;
  }

  const partySize = DBTour.PartySize;

  for (let i = 0; i < Times / partySize; i++) {
    const partyCode = uuidv4();
    const partyMembers = [];
    const AcceptedAt = new Date();

    for (let j = 0; j < partySize; j++) {
      const UserId = await GenerateUserId();
      const Username = `Tournament-SDK #${Math.random().toString(36).substring(2, 8)}`;
      const IsPartyLeader = j === 0;

      partyMembers.push({
        UserId,
        Username,
        Status: 1,
        IsPartyLeader,
      });
    }

    for (const member of partyMembers) {
      const user = new BackboneUser({
        Username: member.Username,
        UserId: member.UserId,
        Tournaments: {
          [TournamentId]: {
            SignedUp: true,
            InviteId: GenerateInviteId(),
            Status: 1,
            AcceptedAt,
            PartyCode: partyCode,
            KnockedOut: false,
            PartyMembers: partyMembers,
            UserMatch: null,
            UserMatches: [],
            UserPosition: [],
            FinalPlace: 0,
          },
        },
      });

      users.push(user.save());
    }
  }

  return await Promise.all(users);
}
