import { Router } from "express";
import { ForService, ServiceType } from "./Service";

const App = Router();



App.get("/", ForService(ServiceType.Public), (_, res) => res.send("Tournament-SDK | Made by Rax"));

App.post("/", ForService(ServiceType.Public), (_, res) => res.send("Tournament-SDK | Made by Rax"));

export default {
  App,
  DefaultAPI: "/",
};
