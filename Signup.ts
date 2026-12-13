import { Router } from "express";
import j from "joi";
import { ValidateBody, ValidateHeaders } from "./Middleware";
import { GenerateInviteId } from "./Extensions";
import { Tournament } from "./Tournament";
import { LPUser } from "./LPUser";
import { BackboneUser } from "./BackboneUser";

const App = Router();
const TournamentSignupSchema = j
  .object({
    backbone_app_id: j.string().required().valid("8561191D-03B7-423E-B779-D2F6E77A3A45"),
    "x-unity-version": j.string().required(),
    access_token: j.string().required(),
  })
  .unknown(true);

const SignupBodySchema = j
  .object({
    tournamentId: j.number().required(),
    accessToken: j.string().required(),
  })
  .unknown(true);

enum TournamentUserStatus {
  Unkown = -1,
  Invited,
  Confirmed,
  Declined,
  PartyNotFull,
  ProcessingSignup,
  ProcessingSignupFail,
  ProcessingSignout,
  ProcessingSignoutFail,
  KickedOutByAdmin,
}

enum TournamentSignUpStatus {
  NotSigned,
  Ok,
  InvalidTournamentIdOrData,
  RequirementsNotMet,
  NotEnoughtForEntry,
  NotOpenedForSignUp,
  TournamentIsFull,
  DatabaseError,
}

App.post(
  "/tournamentSignup",
  ValidateHeaders(TournamentSignupSchema),
  ValidateBody(SignupBodySchema),
  async (req, res) => {
    const TournamentId = req.body.tournamentId.toString();
    const AccessToken = req.body.accessToken.toString();

    const [LoginProviderUser, CheckTournament] = await Promise.all([
      LPUser.findOne({ AccessToken: AccessToken }).lean(),
      Tournament.findOne({ TournamentId: req.body.tournamentId }).lean(),
    ]);

    if (!LoginProviderUser) return res.status(401).json({ message: "Unauthorized" });

    if (!CheckTournament) {
      return res.status(200).json({
        status: TournamentSignUpStatus.InvalidTournamentIdOrData,
        inviteId: null,
        inviteStatus: TournamentUserStatus.Invited,
        tournamentId: TournamentId,
      });
    }

    const Now = new Date();
    if (Now < CheckTournament.SignupStart) {
      return res.status(200).json({
        status: TournamentSignUpStatus.NotOpenedForSignUp,
        inviteId: null,
        inviteStatus: TournamentUserStatus.Invited,
        tournamentId: TournamentId,
      });
    }

    if (Now > CheckTournament.StartTime) {
      return res.status(200).json({
        status: TournamentSignUpStatus.InvalidTournamentIdOrData,
        inviteId: null,
        inviteStatus: TournamentUserStatus.Invited,
        tournamentId: TournamentId,
      });
    }

    if (CheckTournament.CurrentInvites >= CheckTournament.MaxInvites) {
      return res.status(200).json({
        status: TournamentSignUpStatus.TournamentIsFull,
        inviteId: null,
        inviteStatus: TournamentUserStatus.Invited,
        tournamentId: TournamentId,
      });
    }

    const DatabaseUser = await BackboneUser.findOne({ UserId: LoginProviderUser.UserId });
    if (!DatabaseUser) {
      return res.status(200).json({
        status: TournamentSignUpStatus.DatabaseError,
        inviteId: null,
        inviteStatus: TournamentUserStatus.Invited,
        tournamentId: TournamentId,
      });
    }

    const ExistingTournamentInfo = DatabaseUser.Tournaments.get(TournamentId);
    if (ExistingTournamentInfo?.SignedUp) {
      return res.status(200).json({
        status: TournamentSignUpStatus.Ok,
        inviteId: ExistingTournamentInfo.InviteId.toString(),
        inviteStatus: TournamentUserStatus.Confirmed,
        tournamentId: TournamentId,
      });
    }

    const MaxRetries = 5;
    let DatabaseTournament = null;

    for (let Retry = 0; Retry < MaxRetries; Retry++) {
      DatabaseTournament = await Tournament.findOneAndUpdate(
        {
          TournamentId: req.body.tournamentId,
          $expr: { $lt: ["$CurrentInvites", "$MaxInvites"] },
        },
        {
          $inc: { CurrentInvites: 1 },
        },
        {
          new: true,
        }
      );

      if (DatabaseTournament) break;

      if (Retry < MaxRetries - 1) {
        await new Promise((Resolve) => setTimeout(Resolve, 50 + Math.random() * 50));
      }
    }

    if (!DatabaseTournament) {
      return res.status(200).json({
        status: TournamentSignUpStatus.TournamentIsFull,
        inviteId: null,
        inviteStatus: TournamentUserStatus.Invited,
        tournamentId: TournamentId,
      });
    }

    const InviteId = GenerateInviteId();

    DatabaseUser.Tournaments.set(TournamentId, {
      SignedUp: true,
      InviteId: InviteId.toString(),
      Status: TournamentUserStatus.Confirmed,
      AcceptedAt: Now,
      PartyMembers: [
        {
          UserId: DatabaseUser.UserId,
          Username: DatabaseUser.Username,
          Status: 1,
          IsPartyLeader: true,
          IsKicked: false,
        },
      ],
      PartyCode: "",
      UserMatch: null,
      UserMatches: [],
      UserPosition: [
        {
          groupid: 0,
          matchloses: 0,
          phaseid: DatabaseTournament.CurrentPhaseId,
          rankposition: 0,
          sameposition: 0,
          totalpoints: 0,
          totalrounds: 0,
        },
      ],
      FinalPlace: 0,
    });

    try {
      await DatabaseUser.save();
    } catch (Error) {
      await Tournament.updateOne({ TournamentId: req.body.tournamentId }, { $inc: { CurrentInvites: -1 } });
      return res.status(200).json({
        status: TournamentSignUpStatus.DatabaseError,
        inviteId: null,
        inviteStatus: TournamentUserStatus.Invited,
        tournamentId: TournamentId,
      });
    }

    return res.status(200).json({
      status: TournamentSignUpStatus.Ok,
      inviteId: InviteId.toString(),
      inviteStatus: TournamentUserStatus.Confirmed,
      tournamentId: TournamentId,
    });
  }
);

export default {
  App,
  DefaultAPI: "/api/v1",
};
