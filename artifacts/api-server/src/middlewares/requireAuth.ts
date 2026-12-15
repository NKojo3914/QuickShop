import { Request, Response, NextFunction } from "express";
import { verifyToken } from "../lib/jwt";

/**
 * Returns the logged-in seller's id if the request carries a valid session,
 * otherwise null. For public routes that show extra fields to the owner.
 */
export function optionalSellerId(req: Request): number | null {
  const token = req.cookies?.auth_token;
  if (!token) return null;
  try {
    return verifyToken(token).sellerId;
  } catch {
    return null;
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = req.cookies?.auth_token;
  if (!token) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  try {
    const payload = verifyToken(token);
    res.locals.seller = payload;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired session" });
  }
}
