import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class ConsigneeDto {
  @IsString() @MinLength(2) name: string;
  @IsString() @MinLength(7) phone: string;
  @IsOptional() @IsString() phone2?: string;
  @IsOptional() @IsString() email?: string;
  @IsString() @MinLength(5) address: string;
  @IsString() @MinLength(2) city: string;
  /** Needed by couriers that route by it (Shiprocket: 6-digit PIN code). */
  @IsOptional() @IsString() postalCode?: string;
  @IsOptional() @IsString() state?: string;
  /** ISO 3166 two-letter code. */
  @IsOptional() @IsString() @Length(2, 2) country?: string;
}

export class BookShipmentDto {
  @IsString() courier: string; // POSTEX | LEOPARDS | TCS | MNP | ...
  @IsOptional() @IsString() accountId?: string;
  @IsString() @MinLength(1) orderRef: string;
  @ValidateNested() @Type(() => ConsigneeDto) consignee: ConsigneeDto;
  @IsInt() @Min(0) @Max(10_000_000) codAmount: number;
  @IsOptional() @IsNumber() @Min(0.1) @Max(500) weightKg?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1000) pieces?: number;
  @IsOptional() @IsString() itemsDescription?: string;
  @IsOptional() @IsString() remarks?: string;
  @IsOptional() @IsBoolean() fragile?: boolean;
  @IsOptional() @IsIn(['NORMAL', 'REVERSE', 'REPLACEMENT']) orderType?: 'NORMAL' | 'REVERSE' | 'REPLACEMENT';
  @IsOptional() @IsString() pickupAddressCode?: string;
  @IsOptional() @IsString() serviceCode?: string;
  /** Value of the goods, for prepaid parcels where codAmount is 0 (Shiprocket order total). */
  @IsOptional() @IsNumber() @Min(0) @Max(10_000_000) declaredValue?: number;
  /** By default a second booking for the same orderRef+courier is rejected to avoid double COD bookings. */
  @IsOptional() @IsBoolean() allowDuplicate?: boolean;
}

export class BulkBookDto {
  /** At most 25, so the request finishes before proxies give up on it. */
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(25) @ValidateNested({ each: true }) @Type(() => BookShipmentDto) items: BookShipmentDto[];
}

export class CreateLoadsheetDto {
  @IsString() courier: string;
  /** Leave out to take every parcel still waiting for pickup. */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @IsString({ each: true }) shipmentIds?: string[];
  @IsOptional() @IsString() accountId?: string;
  @IsOptional() @IsString() pickupLocationId?: string;
  @IsOptional() @IsString() @Length(1, 60) riderName?: string;
  @IsOptional() @IsString() @Length(1, 30) riderCode?: string;
}

/** Send exactly one of the two. */
export class ResolveLoadsheetDto {
  /** The number found in the courier portal. */
  @IsOptional() @IsString() @Length(1, 40) loadsheetNumber?: string;
  @IsOptional() @IsBoolean() notCreated?: boolean;
}

export class LabelsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsString({ each: true }) ids: string[];
}

export class CancelShipmentDto {
  /** M&P only: the location to void from, if not the one the parcel was booked from. */
  @IsOptional() @IsString() pickupAddressCode?: string;
}

/** Send exactly one of the two. */
export class ResolveBookingDto {
  /** The number found in the courier portal. */
  @IsOptional() @IsString() @Length(4, 40) trackingNumber?: string;
  /** The portal shows no parcel for this order. */
  @IsOptional() @IsBoolean() notBooked?: boolean;
}

export class TrackItemDto {
  @IsString() courier: string;
  @IsString() trackingNumber: string;
  @IsOptional() @IsString() accountId?: string;
}

export class TrackBulkDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => TrackItemDto) items: TrackItemDto[];
}

export class ListShipmentsQuery {
  @IsOptional() @IsString() courier?: string;
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() orderRef?: string;
  @IsOptional() @IsString() trackingNumber?: string;
  /** PAID, or PENDING (delivered cash parcels not paid out yet). */
  @IsOptional() @IsString() payment?: string;
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() to?: string;
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

export class PaymentSummaryQuery {
  @IsOptional() @IsString() courier?: string;
  /** Delivery date, YYYY-MM-DD. */
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() to?: string;
}
