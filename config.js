import { FLAVOR } from "./flavor.js";

// Production (what everyone installs).
const PROD_FIREBASE = {
  apiKey: "AIzaSyDphA090liCwD1C6TDPfjZrZFewnk5Z3yI",
  authDomain: "employee-management-8cb26.firebaseapp.com",
  projectId: "employee-management-8cb26",
  storageBucket: "employee-management-8cb26.firebasestorage.app",
  messagingSenderId: "241361442701",
  appId: "1:241361442701:web:b6b3c26265636382868fc4",
  measurementId: "G-6QSGNVYT4Q",
};

// The Dev build ("Activity Tracker Dev"): the Dev Firebase project.
const DEV_FIREBASE = {
  apiKey: "AIzaSyDZi7ARPwDvj9Ea5w7ZNTlFPxeH5FqRl2w",
  authDomain: "employee-management-12704.firebaseapp.com",
  projectId: "employee-management-12704",
  storageBucket: "employee-management-12704.appspot.com",
  messagingSenderId: "931937473525",
  appId: "1:931937473525:web:7f61897c30eba34f9c06bc",
  measurementId: "G-RKXRLW222Q",
};

export const IS_DEV_BUILD = FLAVOR === "dev";
export const firebaseConfig = IS_DEV_BUILD ? DEV_FIREBASE : PROD_FIREBASE;

// Screenshots: private S3 bucket, written with Cognito credentials (no secrets).
const PROD_S3 = {
  region: "eu-west-2",
  bucket: "activity-tracker-screenshots-941399479989",
  identityPoolId: "eu-west-2:2f60d5cb-19d4-4e9b-8012-da241133f599",
};

// The Dev build: its own bucket and sign-in pool (Dev Firebase logins).
const DEV_S3 = {
  region: "eu-west-2",
  bucket: "activity-tracker-screenshots-dev-941399479989",
  identityPoolId: "eu-west-2:2ec7ddf9-ab1e-4280-8311-0bf4be3c476d",
};
export const s3Config = IS_DEV_BUILD ? DEV_S3 : PROD_S3;
