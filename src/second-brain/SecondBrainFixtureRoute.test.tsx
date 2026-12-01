import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { SecondBrainFixtureRoute } from "./SecondBrainFixtureRoute";

describe("SecondBrainFixtureRoute", () => {
  it("labels the route as isolated fixture data before a project is created", () => {
    render(<SecondBrainFixtureRoute />);

    expect(
      screen.getByText("Fixture-only data. No external service or persistent state is used."),
    ).toBeInTheDocument();
    expect(screen.getByText("0 active projects")).toBeInTheDocument();
  });

  it("moves a fixture-vault activity from blocked to ready after its predecessor completes", async () => {
    const user = userEvent.setup();
    render(<SecondBrainFixtureRoute />);

    await user.click(screen.getByRole("button", { name: "New project" }));
    await user.type(screen.getByLabelText("Project name"), "Recover local index");
    await user.type(screen.getByLabelText("Outcome"), "Prove the local unlock path");
    await user.click(screen.getByRole("button", { name: "Save project" }));

    await user.click(screen.getByRole("button", { name: "Add fixture activities" }));
    await user.click(screen.getByRole("button", { name: "Add blocking dependency" }));

    expect(screen.getByText("Run recovery verification")).toBeInTheDocument();
    expect(screen.getByText("Blocked by: Capture fixture evidence")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Complete fixture predecessor" }));

    expect(screen.getByText("Capture fixture evidence")).toBeInTheDocument();
    expect(screen.getByText("Run recovery verification")).toBeInTheDocument();
    expect(screen.getAllByText("Ready")).toHaveLength(1);
  });
});
