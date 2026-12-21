import { Request, Response, NextFunction } from 'express';
import { AppError } from '../errors/AppError';
import logger from '../config/logger';
import { redactSensitiveLogValues } from '../utils/logRedaction';

export function errorHandler(
  err: Error | AppError,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const isBankAccountRequest = req.path.includes('/bank-accounts');
  const sensitiveValues = isBankAccountRequest
    ? [
        req.body?.accountNumber,
        req.body?.ifscCode,
        req.body?.accountHolderName,
        req.body?.email,
        req.body?.phone,
        req.body?.userId,
      ]
    : [];
  const errorMessage = redactSensitiveLogValues(err.message, sensitiveValues);
  const errorStack =
    err.stack && isBankAccountRequest
      ? redactSensitiveLogValues(err.stack, sensitiveValues)
      : err.stack;

  logger.error('Error:', {
    message: errorMessage,
    stack: errorStack,
    url: req.url,
    method: req.method
  });

  // If it's an AppError, use its status code
  if (err instanceof AppError) {
    const statusCode = err.statusCode || 500;
    const errMessage = err.message || 'Internal Server Error';
    
    res.status(statusCode).json({
      success: false,
      error: errMessage,
      ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
    });
    return;
  }

  // Default to 500 for unknown errors
  const statusCode = (err as any).statusCode || 500;
  const errMessage = err.message || 'Internal Server Error';
  
  res.status(statusCode).json({
    success: false,
    error: 'Internal Server Error',
    message: process.env.NODE_ENV === 'development' ? errMessage : 'An unexpected error occurred',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
}

// Async handler wrapper to catch errors in async route handlers
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<any>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}



