import { expect, test } from "bun:test";
import { ticketUrl } from "./jira";

const issues = [{ key: "ABC-1", url: "https://x.atlassian.net/browse/ABC-1" }];

test("a ticket the feed never fetched, as on a review request, links to the same Jira site", () => {
  expect(ticketUrl("ABC-1", ["ABC"], issues)).toBe("https://x.atlassian.net/browse/ABC-1");
  expect(ticketUrl("ABC-99", ["ABC"], issues)).toBe("https://x.atlassian.net/browse/ABC-99");
});
test("a key that isn't one of the project's tickets has no link, nor does any key before the site is known", () => {
  expect(ticketUrl("XYZ-1", ["ABC"], issues)).toBeNull();
  expect(ticketUrl("app#12", ["ABC"], issues)).toBeNull();
  expect(ticketUrl("ABC-99", ["ABC"], [])).toBeNull();
  expect(ticketUrl("ABC-99", undefined, issues)).toBeNull();
});
