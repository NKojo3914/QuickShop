import { Router, type IRouter } from "express";
import { eq, and, sql } from "drizzle-orm";
import { db, storesTable, productsTable } from "@workspace/db";

const router: IRouter = Router();

/**
 * GET /api/marketplace/products?category=&limit=48
 * Returns in-stock products across all stores for the marketplace discovery view.
 * Each product includes the store name, slug and currency for display and linking.
 */
router.get("/marketplace/products", async (req, res): Promise<void> => {
  const limit = Math.min(
    parseInt(typeof req.query.limit === "string" ? req.query.limit : "48", 10) || 48,
    100,
  );
  const category =
    typeof req.query.category === "string" ? req.query.category.trim() : null;

  const whereClause = category
    ? and(eq(productsTable.inStock, true), eq(productsTable.category, category))
    : eq(productsTable.inStock, true);

  const products = await db
    .select({
      id: productsTable.id,
      name: productsTable.name,
      price: productsTable.price,
      imageUrl: productsTable.imageUrl,
      inStock: productsTable.inStock,
      category: productsTable.category,
      storeName: storesTable.name,
      storeSlug: storesTable.slug,
      currency: storesTable.currency,
    })
    .from(productsTable)
    .innerJoin(storesTable, eq(storesTable.id, productsTable.storeId))
    .where(whereClause)
    .orderBy(sql`${productsTable.createdAt} desc`)
    .limit(limit);

  res.json(products);
});

export default router;
