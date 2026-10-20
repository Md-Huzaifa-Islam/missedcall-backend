/** Demo businesses for `pnpm seed` (spec §9). */

export interface SeedBusiness {
  key: 'glow' | 'bright';
  name: string;
  type: 'SALON' | 'CLINIC';
  timezone: string;
  phoneNumber: string;
  address: string;
  tone: 'FRIENDLY' | 'PROFESSIONAL';
  about: string;
  owner: { email: string; name: string };
  hours: { weekday: number; open: string; close: string }[];
  staff: { name: string; hours: { weekday: number; start: string; end: string }[] }[];
  services: {
    name: string;
    durationMin: number;
    priceCents: number;
    bufferMin: number;
    staff: string[];
    phrase: string;
  }[];
  faqs: { question: string; answer: string }[];
  /** Customer questions that should hit the FAQ. */
  faqQuestions: string[];
  /** Conversation mix: how many of each scenario over the 30 days. */
  mix: {
    book: number;
    faq: number;
    priceThenBook: number;
    callback: number;
    human: number;
    noReply: number;
    stop: number;
    reschedule: number;
    cancel: number;
  };
}

const days = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

export const DEMO_PASSWORD = 'Demo1234!';

export const BUSINESSES: SeedBusiness[] = [
  {
    key: 'glow',
    name: 'Glow Studio Salon',
    type: 'SALON',
    timezone: 'America/New_York',
    phoneNumber: '+15550100101',
    address: '214 Bedford Ave, Brooklyn, NY 11249',
    tone: 'FRIENDLY',
    about:
      'Neighbourhood hair salon in Williamsburg: cuts, color and blowouts. Walk-ins welcome when a chair is free.',
    owner: { email: 'owner@glowstudio.dev', name: 'Jess Moreno' },
    hours: [
      ...days(1, 5).map((weekday) => ({ weekday, open: '09:00', close: '19:00' })),
      { weekday: 6, open: '09:00', close: '17:00' },
    ],
    staff: [
      {
        name: 'Mia',
        hours: days(1, 5).map((weekday) => ({ weekday, start: '09:00', end: '17:00' })),
      },
      {
        name: 'Leo',
        hours: [
          ...days(2, 5).map((weekday) => ({ weekday, start: '11:00', end: '19:00' })),
          { weekday: 6, start: '09:00', end: '17:00' },
        ],
      },
      {
        name: 'Ava',
        hours: [1, 3, 5, 6].map((weekday) => ({
          weekday,
          start: '09:00',
          end: weekday === 6 ? '17:00' : '18:00',
        })),
      },
    ],
    services: [
      {
        name: 'Haircut',
        durationMin: 45,
        priceCents: 4500,
        bufferMin: 15,
        staff: ['Mia', 'Leo', 'Ava'],
        phrase: 'a haircut',
      },
      {
        name: 'Kids Haircut',
        durationMin: 30,
        priceCents: 2500,
        bufferMin: 10,
        staff: ['Mia', 'Ava'],
        phrase: 'a kids haircut for my son',
      },
      {
        name: 'Beard Trim',
        durationMin: 20,
        priceCents: 2000,
        bufferMin: 10,
        staff: ['Leo'],
        phrase: 'a beard trim',
      },
      {
        name: 'Color',
        durationMin: 90,
        priceCents: 9500,
        bufferMin: 15,
        staff: ['Mia', 'Ava'],
        phrase: 'color',
      },
      {
        name: 'Highlights',
        durationMin: 120,
        priceCents: 13000,
        bufferMin: 15,
        staff: ['Ava'],
        phrase: 'highlights',
      },
      {
        name: 'Blowout',
        durationMin: 30,
        priceCents: 3500,
        bufferMin: 10,
        staff: ['Mia', 'Leo', 'Ava'],
        phrase: 'a blowout',
      },
    ],
    faqs: [
      {
        question: 'Is there parking nearby?',
        answer: 'Street parking on Bedford Ave, and the Wythe Ave garage is 2 minutes away.',
      },
      {
        question: 'What is your cancellation policy?',
        answer:
          'Please give us 24 hours notice to cancel or reschedule. Late cancellations and no-shows are charged $20.',
      },
      {
        question: 'What are your prices?',
        answer:
          'Haircut $45, Kids Haircut $25, Beard Trim $20, Blowout $35, Color $95, Highlights $130.',
      },
      {
        question: 'Do you take walk-ins?',
        answer: 'Yes, when a chair is free. Booking ahead guarantees your spot.',
      },
      {
        question: 'What payment methods do you accept?',
        answer: 'Cash, all major cards, Apple Pay and Google Pay.',
      },
    ],
    faqQuestions: [
      'Is there parking near you?',
      "What's your cancellation policy?",
      'Do you take walk-ins?',
      'What payment methods do you accept?',
      'What are your prices?',
    ],
    mix: {
      book: 32,
      faq: 6,
      priceThenBook: 6,
      callback: 4,
      human: 3,
      noReply: 6,
      stop: 1,
      reschedule: 1,
      cancel: 1,
    },
  },
  {
    key: 'bright',
    name: 'BrightSmile Dental',
    type: 'CLINIC',
    timezone: 'America/Chicago',
    phoneNumber: '+15550100202',
    address: '1800 N Halsted St, Chicago, IL 60614',
    tone: 'PROFESSIONAL',
    about:
      'Family dental clinic in Lincoln Park offering checkups, fillings, whitening and same-day emergency visits.',
    owner: { email: 'owner@brightsmile.dev', name: 'Dr. Priya Patel' },
    hours: days(1, 5).map((weekday) => ({ weekday, open: '08:00', close: '17:00' })),
    staff: [
      {
        name: 'Dr. Patel',
        hours: days(1, 5).map((weekday) => ({ weekday, start: '08:00', end: '17:00' })),
      },
      {
        name: 'Dr. Kim',
        hours: days(1, 4).map((weekday) => ({ weekday, start: '09:00', end: '17:00' })),
      },
    ],
    services: [
      {
        name: 'Checkup & Cleaning',
        durationMin: 60,
        priceCents: 12000,
        bufferMin: 10,
        staff: ['Dr. Patel', 'Dr. Kim'],
        phrase: 'a checkup and cleaning',
      },
      {
        name: 'Filling',
        durationMin: 60,
        priceCents: 18000,
        bufferMin: 15,
        staff: ['Dr. Patel', 'Dr. Kim'],
        phrase: 'a filling',
      },
      {
        name: 'Teeth Whitening',
        durationMin: 90,
        priceCents: 25000,
        bufferMin: 15,
        staff: ['Dr. Kim'],
        phrase: 'teeth whitening',
      },
      {
        name: 'Emergency Visit',
        durationMin: 30,
        priceCents: 15000,
        bufferMin: 10,
        staff: ['Dr. Patel', 'Dr. Kim'],
        phrase: 'an emergency visit, I have a toothache',
      },
    ],
    faqs: [
      {
        question: 'Which insurance do you accept?',
        answer:
          'We accept Delta Dental, Cigna and Aetna PPO plans. We also offer a membership plan for patients without insurance.',
      },
      {
        question: 'Is there parking?',
        answer: 'Free patient parking behind the building, entrance on Willow St.',
      },
      {
        question: 'Are you accepting new patients?',
        answer:
          'Yes, we welcome new patients of all ages. Please arrive 10 minutes early to fill in forms.',
      },
      {
        question: 'What is your cancellation policy?',
        answer:
          'Please cancel at least 24 hours ahead so we can offer the time to another patient.',
      },
    ],
    faqQuestions: [
      'Which insurance do you accept?',
      'Are you accepting new patients?',
      'Is there parking?',
      'What is your cancellation policy?',
    ],
    mix: {
      book: 14,
      faq: 4,
      priceThenBook: 3,
      callback: 3,
      human: 1,
      noReply: 4,
      stop: 1,
      reschedule: 0,
      cancel: 1,
    },
  },
];

export const FIRST_NAMES = [
  'Sarah',
  'James',
  'Priya',
  'Marcus',
  'Elena',
  'Tom',
  'Aisha',
  'Daniel',
  'Grace',
  'Omar',
  'Lucy',
  'Kevin',
  'Nina',
  'Carlos',
  'Hannah',
  'Ben',
  'Zoe',
  'Ryan',
  'Maya',
  'Leo',
  'Chloe',
  'Andre',
  'Ivy',
  'Sam',
  'Rosa',
  'Ethan',
  'Fatima',
  'Noah',
  'Julia',
  'Victor',
];
export const LAST_NAMES = [
  'Lee',
  'Park',
  'Nguyen',
  'Garcia',
  'Smith',
  'Okafor',
  'Rossi',
  'Cohen',
  'Patel',
  'Kim',
  'Brown',
  'Silva',
  'Murphy',
  'Haddad',
  'Novak',
  'Ito',
];
export const CALLBACK_REASONS = [
  'a question about a group booking for a wedding',
  'whether you can fit me in this week',
  'a quote for a larger job',
  'my last visit',
  'a gift card',
];
export const HUMAN_ASKS = [
  'Can I speak to a real person? I have a question about my bill.',
  'I need to talk to someone about a complaint.',
  'Can a staff member call me? Prefer talking to a human.',
];
