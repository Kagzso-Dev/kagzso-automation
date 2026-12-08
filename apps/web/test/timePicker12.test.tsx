import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { from24, TimePicker12, to24 } from "../src/components/TimePicker12";

// The schedule cards' 12-hour time control: shows hour / minute / AM-PM, hands back 24-hour "HH:mm".

afterEach(cleanup);

describe("12-hour ↔ 24-hour", () => {
  it.each([
    ["00:00", 12, 0, false],
    ["00:30", 12, 30, false],
    ["08:05", 8, 5, false],
    ["12:00", 12, 0, true],
    ["13:45", 1, 45, true],
    ["23:59", 11, 59, true],
  ])("%s ↔ %i:%i %s", (hhmm, hour, minute, pm) => {
    expect(from24(hhmm)).toEqual({ hour, minute, pm });
    expect(to24(hour, minute, pm)).toBe(hhmm);
  });
});

describe("TimePicker12", () => {
  it("shows 1:45 PM for 13:45 and saves 24-hour values", () => {
    const onChange = vi.fn();
    render(<TimePicker12 id="t" label="Start time" value="13:45" onChange={onChange} />);
    expect((screen.getByLabelText("Start time: hour") as HTMLSelectElement).value).toBe("1");
    expect((screen.getByLabelText("Start time: minute") as HTMLSelectElement).value).toBe("45");
    expect(screen.getByRole("radio", { name: "PM" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByRole("radio", { name: "AM" }));
    expect(onChange).toHaveBeenLastCalledWith("01:45");
    fireEvent.change(screen.getByLabelText("Start time: hour"), { target: { value: "12" } });
    expect(onChange).toHaveBeenLastCalledWith("12:45"); // 12 PM = noon
    fireEvent.change(screen.getByLabelText("Start time: minute"), { target: { value: "5" } });
    expect(onChange).toHaveBeenLastCalledWith("13:05");
  });

  it("shows (next day) when asked", () => {
    render(<TimePicker12 id="e" label="End time" value="02:00" onChange={() => {}} suffix="(next day)" />);
    expect(screen.getByText("(next day)")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "AM" }).getAttribute("aria-checked")).toBe("true");
  });
});
