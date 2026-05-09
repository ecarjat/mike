import { NextFunction, Request, Response } from "express";

type ExpressLayer = {
  handle: unknown;
};

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;
type PromiseLikeResult = { catch: (onRejected: (error: unknown) => void) => void };

function isPromiseLike(value: unknown): value is PromiseLikeResult {
  return (
    !!value &&
    typeof value === "object" &&
    "catch" in value &&
    typeof (value as { catch?: unknown }).catch === "function"
  );
}

// Express 4 does not forward rejected promises from async route handlers to
// error middleware. Patch the internal layer once so all async handlers behave
// like synchronous throwers.
export function installExpressAsyncErrors(): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Layer = require("express/lib/router/layer");
  const prototype = Layer.prototype as ExpressLayer & {
    handle_request?: Handler;
    __mikeAsyncErrorsInstalled?: boolean;
  };

  if (prototype.__mikeAsyncErrorsInstalled) return;

  const original = prototype.handle_request;
  if (typeof original !== "function") return;

  prototype.handle_request = function handleRequest(
    this: ExpressLayer,
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    const handler = this.handle;
    if (typeof handler !== "function") {
      return original.call(this, req, res, next);
    }

    // Error handlers have four args and are invoked by Express separately.
    if (handler.length > 3) {
      return original.call(this, req, res, next);
    }

    try {
      const result = (handler as Handler)(req, res, next);
      if (isPromiseLike(result)) result.catch(next);
      return result;
    } catch (error) {
      return next(error);
    }
  };

  prototype.__mikeAsyncErrorsInstalled = true;
}
