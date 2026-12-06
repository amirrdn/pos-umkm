import { Request, Response, NextFunction } from 'express';
import { SubscriptionTier } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { isPlatformAdmin } from '../lib/roles';
import { getJwtSecret } from '../lib/jwtConfig';
import { validateJwtPayload } from '../lib/jwtPayload';
import { isSubscriptionExpired } from '../lib/subscription';
import { logError } from '../lib/logger';

/**
 * Middleware untuk mengecek apakah langganan tenant saat ini kedaluwarsa.
 * Dipasang secara global untuk memblokir aksi menulis (POST, PUT, PATCH, DELETE) jika expired.
 */
export async function checkSubscriptionStatus(req: Request, res: Response, next: NextFunction) {
  try {
    let tenantId = (req.header('x-tenant-id') || req.header('X-Tenant-Id')) ?? undefined;
    let platformAdminBypass = req.isPlatformAdmin === true;

    const authHeader = req.headers.authorization;
    if (authHeader) {
      const parts = authHeader.split(' ');
      if (parts.length === 2 && parts[0] === 'Bearer') {
        const token = parts[1];
        const secretKey = getJwtSecret();
        try {
          const decoded = jwt.verify(token, secretKey);
          const validated = validateJwtPayload(decoded);
          if (!tenantId && validated.tenantId) {
            tenantId = validated.tenantId;
          }
          if (!platformAdminBypass && Array.isArray(validated.roles)) {
            platformAdminBypass = isPlatformAdmin(validated.roles);
          }
        } catch {
          // Validasi token from middleware already verified in authMiddleware
        }
      }
    }

    if (platformAdminBypass) {
      return next();
    }

    if (!tenantId) {
      return next();
    }

    const isWriteOperation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (!isWriteOperation) {
      return next();
    }

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { subscriptionStatus: true, subscriptionExpiresAt: true },
    });

    if (tenant && isSubscriptionExpired(tenant)) {
      const isWebhookRoute =
        req.originalUrl.includes('/api/subscriptions/webhook') ||
        req.originalUrl.includes('/api/transactions/midtrans-webhook');

      if (!isWebhookRoute) {
        return res.status(403).json({
          success: false,
          error: 'SUBSCRIPTION_EXPIRED',
          message:
            'Masa langganan Anda telah habis. Akses menulis data diblokir. Harap lakukan pembayaran untuk melanjutkan.',
        });
      }
    }

    return next();
  } catch (error) {
    logError('checkSubscriptionStatus', error);
    return res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan internal server saat memvalidasi status langganan.',
    });
  }
}

/**
 * Middleware untuk membatasi fitur premium berdasarkan tingkatan paket langganan (Tier).
 * Dipasang pada route-specific yang membutuhkan paket tertentu — wajib setelah tenantMiddleware.
 */
export function requireTier(allowedTiers: SubscriptionTier[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (req.isPlatformAdmin) {
        return next();
      }

      const tenant = req.tenant;
      if (!tenant) {
        return res.status(400).json({
          success: false,
          message: 'Akses Ditolak: Konteks tenant tidak ditemukan.',
        });
      }

      if (isSubscriptionExpired(tenant)) {
        return res.status(403).json({
          success: false,
          error: 'SUBSCRIPTION_EXPIRED',
          message: 'Masa langganan Anda telah habis. Harap selesaikan pembayaran untuk mengakses fitur ini.',
        });
      }

      if (!allowedTiers.includes(tenant.subscriptionTier)) {
        return res.status(403).json({
          success: false,
          error: 'TIER_INSUFFICIENT',
          message: 'Fitur premium ini tidak tersedia pada tingkat paket Anda saat ini. Silakan lakukan upgrade.',
        });
      }

      return next();
    } catch (error) {
      logError('requireTier', error);
      return res.status(500).json({
        success: false,
        message: 'Terjadi kesalahan internal server saat memverifikasi tingkat akses fitur.',
      });
    }
  };
}
