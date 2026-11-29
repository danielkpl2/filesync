import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { mockFetch } from "../test/mockApi";
import { LoginPage } from "./LoginPage";

describe("LoginPage", () => {
  it("shows an error for a wrong password", async () => {
    mockFetch({ "POST /api/auth/login": { status: 401, body: { title: "Invalid password" } } });
    const onLoggedIn = vi.fn();
    render(<LoginPage onLoggedIn={onLoggedIn} />);

    await userEvent.type(screen.getByLabelText("Password"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid password");
    expect(onLoggedIn).not.toHaveBeenCalled();
  });

  it("explains rate limiting", async () => {
    mockFetch({ "POST /api/auth/login": { status: 429 } });
    render(<LoginPage onLoggedIn={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts");
  });

  it("sends the password and signs in", async () => {
    const calls = mockFetch({ "POST /api/auth/login": { status: 204 } });
    const onLoggedIn = vi.fn();
    render(<LoginPage onLoggedIn={onLoggedIn} />);

    await userEvent.type(screen.getByLabelText("Password"), "secret{Enter}");

    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalled());
    expect(calls[0]).toMatchObject({ method: "POST", url: "/api/auth/login", body: { password: "secret" } });
  });
});
