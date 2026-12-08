# Doctor Appointment System — Web & Backend

Web application and serverless backend for the Doctor Appointment System.

## Live Application Links

- [Web Admin Portal](https://doctor-appointment-web-dxtx.vercel.app/admin)
- [Android APK build on EAS](https://expo.dev/accounts/doctor-appointment-system-niti/projects/doctor-appointment-system/builds/1b7705e3-3266-4e66-9255-e87e1514cd89) — Android package `com.cybernetics.doctorappointment`, version `1.0.0`. The EAS build page may require an Expo account. Device installation and launch have not yet been verified.

## Repositories

- Web frontend and backend: `doctor-appointment-web`
- Expo Android/iOS client: `doctor-appointment-mobile`

## Local Development

Install dependencies and run the web app:

```bash
npm install
npm run dev
```

The Next.js application is available at `http://localhost:3000` during local development.

## Backend

The backend is implemented with AWS SAM and includes API Gateway routes for authentication, appointments, doctors, notifications, payments, prescriptions, and reports. Use the backend package scripts for typechecking, tests, and packaging.

## Documentation

- [Next.js Documentation](https://nextjs.org/docs)
- [AWS SAM Documentation](https://docs.aws.amazon.com/serverless-application-model/)
- [Expo EAS Build](https://docs.expo.dev/build/introduction/)
