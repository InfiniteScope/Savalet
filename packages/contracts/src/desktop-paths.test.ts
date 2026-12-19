import assert from "node:assert/strict";
import test from "node:test";
import { desktopDataParent } from "./desktop-paths.ts";

test("desktop integration resolves user data independently of the Agent's project", () => {
  const home = "/home/阿桐";
  assert.equal(desktopDataParent("linux", {}, home), home + "/.local/share");
  assert.equal(desktopDataParent("linux", { XDG_DATA_HOME: "../other" }, home), home + "/.local/share");
  assert.equal(desktopDataParent("linux", { XDG_DATA_HOME: "/media/local data" }, home), "/media/local data");
  assert.equal(desktopDataParent("darwin", { XDG_DATA_HOME: "/tmp" }, home), home + "/Library/Application Support");
  assert.equal(desktopDataParent("win32", { LOCALAPPDATA: "E:\\Local Data" }, "C:\\user"), "E:\\Local Data");
  assert.equal(desktopDataParent("win32", {}, "C:\\user"), "C:\\user\\AppData\\Local");
});
