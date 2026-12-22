import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus, Logger } from '@nestjs/common';
import { CourierError, NotSupportedError } from '../couriers/courier.errors';

/** Only a courier's structured answer is passed on. Its raw error pages can hold request details. */
const structured = (raw: unknown) => (raw && typeof raw === 'object' && !Buffer.isBuffer(raw) && !(raw instanceof ArrayBuffer) ? raw : undefined);

/** The API's answer for an adapter error. Also used per item by bulk booking. */
export function describeCourierError(err: CourierError) {
  let status = HttpStatus.UNPROCESSABLE_ENTITY; // courier refused the request (validation etc.)
  let code = 'COURIER_REJECTED';
  if (err instanceof NotSupportedError) {
    status = HttpStatus.NOT_IMPLEMENTED;
    code = 'NOT_SUPPORTED';
  } else if (err.opts.httpStatus === 401 || err.opts.httpStatus === 403 || /unauthorized/i.test(err.message)) {
    status = HttpStatus.BAD_GATEWAY;
    code = 'COURIER_AUTH_FAILED';
  } else if (err.retriable) {
    status = HttpStatus.SERVICE_UNAVAILABLE;
    code = 'COURIER_UNAVAILABLE';
  }
  return { statusCode: status, code, courier: err.courier, message: err.message, retriable: err.retriable };
}

/** Turns adapter errors into clean HTTP responses instead of 500s. */
@Catch(CourierError)
export class CourierErrorFilter implements ExceptionFilter {
  private log = new Logger('CourierError');

  catch(err: CourierError, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    const body = describeCourierError(err);
    this.log.warn(`${body.code}: ${err.message}`);
    res.status(body.statusCode).json({ ...body, details: structured(err.opts.raw) });
  }
}
