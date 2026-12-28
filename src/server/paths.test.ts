import { expect, test } from "bun:test";
import { pathKey, posix, projectDirName, within } from "./paths";

const WIN = true, MAC = false;

test("a Windows path is written with forward slashes, and a POSIX path is left alone", () => {
  expect(posix("C:\\Users\\me\\Projects\\app", WIN)).toBe("C:/Users/me/Projects/app");
  expect(posix("/Users/me/odd\\name", MAC)).toBe("/Users/me/odd\\name");
});

test("a folder is inside itself and its parents, and not inside a sibling whose name starts the same", () => {
  expect(within("/p/app", "/p/app", MAC)).toBe(true);
  expect(within("/p/app", "/p/app/src", MAC)).toBe(true);
  expect(within("/p/app/", "/p/app", MAC)).toBe(true);
  expect(within("/p/app", "/p/app-two", MAC)).toBe(false);
  expect(within("/p/app", "/P/APP", MAC)).toBe(false);
});

test("on Windows git's slashes, herdr's backslashes and either case name the same folder", () => {
  expect(within("C:\\Users\\me\\Projects\\app", "c:/Users/me/Projects/app/.claude/worktrees/x", WIN)).toBe(true);
  expect(within("C:\\Users\\me\\Projects\\app", "C:\\Users\\me\\Projects\\app-two", WIN)).toBe(false);
  expect(pathKey("C:\\Users\\Me\\", WIN)).toBe(pathKey("c:/users/me", WIN));
});

test("a working directory's transcript folder is named as Claude Code names it", () => {
  expect(projectDirName("/a/b.c/d", MAC)).toBe("-a-b-c-d");
  expect(projectDirName("C:\\Users\\me\\Projects\\app\\.claude\\worktrees\\x", WIN)).toBe("C--Users-me-Projects-app--claude-worktrees-x");
});
