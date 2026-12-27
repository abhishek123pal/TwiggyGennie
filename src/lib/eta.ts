export type Coordinates = {
  latitude: number;
  longitude: number;
};

export type EtaInput = {
  prepMinutes: number;
  restaurant?: Coordinates | null;
  destination?: Coordinates | null;
  restaurantEstimateMinutes?: number | null;
};

export type EtaSource =
  | "prep_plus_haversine"
  | "restaurant_estimate"
  | "fallback_default";

export type EtaResult = {
  estimatedMinutes: number;
  etaSource: EtaSource;
};

const EARTH_RADIUS_KM = 6_371;
const AVERAGE_DELIVERY_SPEED_KMH = 20;
const DELIVERY_BUFFER_MINUTES = 5;
const DEFAULT_TRANSIT_MINUTES = 30;

function isValidCoordinates(value: Coordinates | null | undefined): value is Coordinates {
  return value !== null &&
    value !== undefined &&
    Number.isFinite(value.latitude) &&
    Number.isFinite(value.longitude) &&
    value.latitude >= -90 &&
    value.latitude <= 90 &&
    value.longitude >= -180 &&
    value.longitude <= 180;
}

export function haversineDistanceKm(from: Coordinates, to: Coordinates): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const latitudeDelta = radians(to.latitude - from.latitude);
  const longitudeDelta = radians(to.longitude - from.longitude);
  const fromLatitude = radians(from.latitude);
  const toLatitude = radians(to.latitude);
  const a =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(fromLatitude) * Math.cos(toLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, a)));
}

export function computeEta(input: EtaInput): EtaResult {
  const prepMinutes = Number.isFinite(input.prepMinutes)
    ? Math.max(0, Math.ceil(input.prepMinutes))
    : 0;

  if (isValidCoordinates(input.restaurant) && isValidCoordinates(input.destination)) {
    const distanceKm = haversineDistanceKm(input.restaurant, input.destination);
    const travelMinutes = Math.ceil(distanceKm / AVERAGE_DELIVERY_SPEED_KMH * 60);
    return {
      estimatedMinutes: prepMinutes + travelMinutes + DELIVERY_BUFFER_MINUTES,
      etaSource: "prep_plus_haversine",
    };
  }

  const restaurantEstimate = input.restaurantEstimateMinutes;
  if (
    typeof restaurantEstimate === "number" &&
    Number.isFinite(restaurantEstimate) &&
    restaurantEstimate >= 0
  ) {
    return {
      estimatedMinutes: Math.ceil(restaurantEstimate),
      etaSource: "restaurant_estimate",
    };
  }

  return {
    estimatedMinutes: prepMinutes + DEFAULT_TRANSIT_MINUTES,
    etaSource: "fallback_default",
  };
}

export type ProjectedOrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED";

export function projectOrderStatus(
  placedAt: Date,
  dbNow: Date,
  estimatedMinutes: number,
): ProjectedOrderStatus {
  const elapsedMinutes = Math.max(0, (dbNow.getTime() - placedAt.getTime()) / 60_000);
  const etaMinutes = Math.max(0, estimatedMinutes);
  if (elapsedMinutes >= etaMinutes) return "DELIVERED";
  if (elapsedMinutes >= etaMinutes * 0.7) return "OUT_FOR_DELIVERY";
  if (elapsedMinutes >= etaMinutes * 0.2) return "PREPARING";
  if (elapsedMinutes >= etaMinutes * 0.1) return "ACCEPTED";
  return "PLACED";
}
