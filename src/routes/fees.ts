import express from 'express';
import { FeeController } from '../controllers/FeeController';
import { serviceAuthMiddleware } from '../middleware/serviceAuth';

const router = express.Router();

/**
 * GET /api/v1/fees/structure
 * Get fee structure (percentages only) for frontend calculation
 * No authentication required - public endpoint (just percentages)
 */
router.get('/structure', FeeController.getFeeStructure);

router.get('/cancellation-policy', serviceAuthMiddleware, FeeController.getCancellationPolicy);
router.put('/cancellation-policy', serviceAuthMiddleware, FeeController.updateCancellationPolicy);

/**
 * GET /api/v1/fees/calculate?amount=:amount
 * Calculate actual fee breakdown for a given task amount
 * No authentication required - public endpoint (calculations only)
 */
router.get('/calculate', FeeController.calculateFees);

/**
 * GET /api/v1/fees/performer-payout-estimate?amount=:amount&taskCategory=:taskCategory
 * Tasker payout estimate — GST on platform fee from CategoryFeeConfig (BIDDING).
 */
router.get('/performer-payout-estimate', FeeController.estimatePerformerPayout);

/**
 * POST /api/v1/fees/book-now/calculate
 * Book Now: per-category GST on service subtotals (customer payment only).
 */
router.post('/book-now/calculate', FeeController.calculateBookNowTotals);

/** Admin: list and upsert per-category fee configs */
router.get('/categories', FeeController.listCategories);
router.put('/categories/:categoryKey', FeeController.upsertCategory);
router.delete('/categories/:categoryKey', FeeController.deleteCategory);

export default router;

