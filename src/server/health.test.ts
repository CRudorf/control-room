import { expect, test } from "bun:test";
import { treeFrom, treeMb } from "./health";

test("a pane's memory is its shell's and everything under it", () => {
  const t = treeFrom("  10 1 1024\n 11 10 2048\n12 11 1024\n 20 1 4096\n");
  expect(treeMb(10, t)).toBe(4);
  expect(treeMb(99, t)).toBe(0);
});
test("on Windows a process whose parent id was reused by a later process isn't that process's child", () => {
  // pid, parent, KB, start time. 11 started before 10, so its real parent is gone and 10 took the id.
  const t = treeFrom("10 1 1024 500\r\n11 10 8192 400\r\n12 10 2048 600\r\n");
  expect(treeMb(10, t)).toBe(3);
});
