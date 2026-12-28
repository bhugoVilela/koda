import { expect, it } from "vitest";
import { cameraOn } from "./flight";
import { type Placed, rowBox } from "./rowBox";

const el = (at: Partial<Placed>): Placed => ({
  offsetLeft: 0,
  offsetTop: 0,
  offsetWidth: 0,
  offsetHeight: 0,
  clientLeft: 0,
  clientTop: 0,
  offsetParent: null,
  ...at,
});
const card = { x: 1000, y: 500, width: 260, height: 1400 };

it("the camera centres on the row, at full size, however tall its series is", () => {
  const node = el({ offsetLeft: 7, offsetTop: 7 });
  const member = el({ offsetLeft: 1, offsetTop: 1100, offsetParent: node });
  const row = el({ offsetTop: 1, offsetWidth: 258, offsetHeight: 80, offsetParent: member });
  const box = rowBox(card, row, node);
  expect(box).toEqual({ x: 1001, y: 1601, width: 258, height: 80 });
  expect(cameraOn([box], { width: 900, height: 600 })).toEqual({ x: 1130, y: 1641, zoom: 1 });
});

it("counts the border of what it sits in", () => {
  const node = el({});
  const series = el({ offsetLeft: 0, offsetTop: 0, clientLeft: 1, clientTop: 1, offsetParent: node });
  const row = el({ offsetTop: 40, offsetWidth: 258, offsetHeight: 80, offsetParent: series });
  expect(rowBox(card, row, node)).toMatchObject({ x: 1001, y: 541 });
});
